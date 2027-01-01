/**
 * Unsent text that follows a person to their other devices. Off unless `DRAFT_SYNC` is set and the person turned it on
 * (`userSettings.draftSyncEnabled`), and never where their organization turned it off (`policy.ts`).
 *
 * Every procedure answers the person's own live sign-in alone, on the web, in the desktop app or on the phone: not an admin acting as them,
 * not an API key, not a browser extension. They run on the caller's own shard, so a chat is named as `slot` and never as `threadId`, which
 * a client would route to the shard of the chat's owner. An answer of a mutation never carries text: the runtime keeps it for a day.
 */
import { secretSpans, secretTokenIds } from "@neore/ai/utils";
import { cutText } from "@neore/ai/utils/cut-text";
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { isHostRunThread } from "../acp/lib/host-thread";
import { callerSignInStanding } from "../auth/lib/caller-session";
import { setDraftNotice } from "../auth/lib/draft-notice";
import { policyOrganizationOf } from "../auth/lib/run-settings";
import type { SessionUser } from "../auth/functions";
import { type CallerPlace, callerPlace } from "../auth/session-organization";
import { DRAFT_SYNC } from "../env";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { vDraftFrom } from "../lib/not-typed-text-validator";
import { onOwnShard } from "../lib/own-shard";
import { patchRow } from "../lib/patch";
import { noteShardActivity } from "../lib/shard-housekeeping";
import { systemDb } from "../lib/rls/scope";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { isWorkerThread } from "../sub-agents/worker-thread";
import { removeDraftsOfOrganization, unsentTextPolicy } from "./policy";
import {
    DRAFT_EXCERPT_CHARS,
    draftExpiry,
    isBaseOf,
    MAX_DRAFT_CHARS,
    MAX_KNOWN_DRAFTS,
    MAX_NEW_CHAT_DRAFTS,
    MAX_OPEN_DRAFTS,
    NEW_CHAT_SLOT,
    OTHER_DEVICE_DAYS,
} from "./rules";
import { type DraftRow, endDraftRow, findDraft, noteEndedDraft, openDrafts, readDraftBody, readDraftChoice, sealDraft } from "./store";
import { vDevice, vDeviceKind, vDraftEnd, vLeft } from "./validators";

const DAY_MS = 24 * 60 * 60 * 1000;

const vId = v.string().min(8).max(MAX_LENGTH.id);
const vSlot = v.string().min(1).max(MAX_LENGTH.id);
/** Why nothing is kept: the person has it off, their organization does, or this sign-in may not ask. */
const vOff = v.union(v.literal("organization"), v.literal("person"), v.literal("signIn"));

type Off = Infer<typeof vOff>;
type Caller = { user: SessionUser };

/** The space a box is in. `notKept`: a chat whose text stays on the device. */
type Place = CallerPlace | { kind: "notKept" };

const organizationOf = (place: Place): string | undefined => (place.kind === "organization" ? place.organizationId : undefined);

/** Whether the caller may use it in the space `place`, and why not. The sign-in is judged before the person's choice: another's learns neither. */
const offReason = async (ctx: Caller & QueryCtx, place: Place): Promise<Off | undefined> => {
    if (!DRAFT_SYNC) {
        return "person";
    }

    if (place.kind === "unknown" || (await callerSignInStanding(ctx)) !== "own") {
        return "signIn";
    }

    const { isOn } = await readDraftChoice(ctx, ctx.user.userId);

    if (!isOn) {
        return "person";
    }

    return (await unsentTextPolicy(ctx, ctx.user.userId, organizationOf(place))) === "allowed" ? undefined : "organization";
};

/**
 * The space of a box: the chat's, or for a new chat the one the person is working in. That one comes from the request's own sign-in, never
 * from `ctx.user.activeOrganization`, which reads the desktop app's and the phone's as personal.
 */
const placeOfSlot = async (ctx: Caller & QueryCtx, slot: string): Promise<Place> => {
    if (slot === NEW_CHAT_SLOT) {
        return await callerPlace(ctx, ctx.user.userId);
    }

    const thread = await ctx.db.get("threads", slot as Id<"threads">);
    const isKept =
        thread?.userId === ctx.user.userId &&
        thread.deleted !== true &&
        thread.deletingAt === undefined &&
        thread.isTemporary !== true &&
        !isThreadLocked(thread) &&
        !isHostRunThread(thread) &&
        !(await isWorkerThread(ctx, slot));

    if (!isKept) {
        return { kind: "notKept" };
    }

    const organizationId = policyOrganizationOf(thread);

    return organizationId ? { kind: "organization", organizationId } : { kind: "personal" };
};

/** Without the drafts of a space whose organization does not allow them now: the box for a new chat shows those of every space. */
const allowedDrafts = async (ctx: Caller & QueryCtx, place: Place, rows: ReadonlyArray<DraftRow>): Promise<DraftRow[]> => {
    const checked = await Promise.all(
        rows.map(async (row) => {
            const isAllowed =
                row.organizationId === undefined ||
                row.organizationId === organizationOf(place) ||
                (await unsentTextPolicy(ctx, ctx.user.userId, row.organizationId)) === "allowed";

            return isAllowed ? [row] : [];
        }),
    );

    return checked.flat();
};

const assertOwnShard = (userId: string): void => {
    if (!onOwnShard(userId)) {
        throw new LunoraError("FORBIDDEN", "Unsent text is kept on your own shard only");
    }
};

const vDraft = v.object({
    /** The organization it was begun in; a device that types on in it sends it along (`saveDraft`). */
    begunIn: v.optional(v.string()),
    device: v.object({ kind: vDeviceKind }),
    draftFrom: v.optional(vDraftFrom),
    draftId: v.string(),
    /** The start of a draft for a new chat, to offer it with; the whole text comes from `getDraftText`. */
    excerpt: v.optional(v.string()),
    /** Its text stays on the device it was typed on: it holds a secret. */
    held: v.optional(v.literal(true)),
    left: v.optional(vLeft),
    revision: v.number(),
    text: v.optional(v.string()),
    updatedAt: v.number(),
});

const answerOf = async (row: DraftRow, slot: string) => {
    const text = await readDraftBody(row);

    return {
        ...(row.organizationId !== undefined && { begunIn: row.organizationId }),
        device: { kind: row.device?.kind ?? ("computer" as const) },
        ...(row.draftFrom !== undefined && { draftFrom: row.draftFrom }),
        draftId: row.draftId,
        ...(row.held === true && { held: true as const }),
        ...(row.left !== undefined && { left: row.left }),
        revision: row.revision,
        ...(text !== undefined && (slot === NEW_CHAT_SLOT ? { excerpt: cutText(text, DRAFT_EXCERPT_CHARS) } : { text })),
        updatedAt: row.updatedAt,
    };
};

/** Whether another device wrote or ended a draft in the last days: only then is it worth following a box live. */
const isOtherDeviceInUse = async (ctx: QueryCtx, userId: string, deviceId: string, open: ReadonlyArray<DraftRow>): Promise<boolean> => {
    // Ended rows hold no text, so this read is small; the newest ones say who typed lately.
    const { page: ended } = await ctx.db.composerDrafts.findMany({ limit: 20, orderBy: [{ expiresOn: "desc" }], where: { state: "ended", userId } });
    const since = ctx.now - OTHER_DEVICE_DAYS * DAY_MS;

    return [...open, ...ended].some((row) => row.device !== undefined && row.device.id !== deviceId && row.updatedAt > since);
};

/**
 * What the server holds of one box, and which of the drafts this device holds are over. A draft the answer does not name is not over: the
 * device keeps its copy.
 */
export const getDrafts = authQuery
    .input({ deviceId: vId, known: v.optional(v.array(vId).max(MAX_KNOWN_DRAFTS)), slot: vSlot })
    .output(
        v.object({
            drafts: v.array(vDraft),
            /** `revision`: the last one that is over. A copy of a later one was never sent, and its device keeps it (`draft-sync.ts#judgeEnd`). */
            ended: v.array(v.object({ as: vDraftEnd, draftId: v.string(), revision: v.number() })),
            /** Whether to follow the box live. */
            follow: v.boolean(),
            off: v.optional(vOff),
            /** The organization turned it off and drafts were deleted: said once, until `acknowledgeDraftsRemoved`. */
            removedByOrganizationAt: v.optional(v.number()),
        }),
    )
    .query(async ({ args: { deviceId, known = [], slot }, ctx }) => {
        const { userId } = ctx.user;
        const place = await placeOfSlot(ctx, slot);
        const off = await offReason(ctx, place);
        const { settings } = await readDraftChoice(ctx, userId);
        const removedAt = !DRAFT_SYNC || off === "signIn" ? undefined : settings?.draftsRemovedByOrganizationAt;
        const notice = removedAt === undefined ? {} : { removedByOrganizationAt: removedAt };

        if (off !== undefined || place.kind === "notKept") {
            return { drafts: [], ended: [], follow: false, ...(off !== undefined && { off }), ...notice };
        }

        const open = await allowedDrafts(ctx, place, await openDrafts(ctx, userId, slot));
        const held = await Promise.all(known.map(async (draftId) => await findDraft(ctx, userId, draftId)));

        return {
            drafts: await Promise.all(open.map(async (row) => await answerOf(row, slot))),
            ended: held.flatMap((row) =>
                row?.state === "ended" && row.endedAs !== undefined ? [{ as: row.endedAs, draftId: row.draftId, revision: row.revision }] : [],
            ),
            follow: await isOtherDeviceInUse(ctx, userId, deviceId, open),
            ...notice,
        };
    });

/** The whole text of one open draft, when the person takes it: `null` when it is over, held back or no longer theirs to read. */
export const getDraftText = authQuery
    .input({ draftId: vId })
    .output(v.union(v.object({ begunIn: v.optional(v.string()), draftFrom: v.optional(vDraftFrom), revision: v.number(), text: v.string() }), v.null()))
    .query(async ({ args: { draftId }, ctx }) => {
        const row = await findDraft(ctx, ctx.user.userId, draftId);

        if (row?.state !== "open" || row.expiresOn <= ctx.now) {
            return null;
        }

        const place = await placeOfSlot(ctx, row.slot);
        const typedIn: Place = row.organizationId === undefined ? place : { kind: "organization", organizationId: row.organizationId };

        if (place.kind === "notKept" || (await offReason(ctx, typedIn)) !== undefined) {
            return null;
        }

        const text = await readDraftBody(row);

        return text === undefined
            ? null
            : {
                  ...(row.organizationId !== undefined && { begunIn: row.organizationId }),
                  ...(row.draftFrom !== undefined && { draftFrom: row.draftFrom }),
                  revision: row.revision,
                  text,
              };
    });

const vSaved = v.union(
    v.object({ revision: v.number(), status: v.literal("saved") }),
    /** Another device changed it since: both stay, and the person chooses (`getDrafts` has the other one). */
    v.object({ status: v.literal("conflict") }),
    /** Its message was sent, or it was ended on another device: it is not brought back. Text typed since is a draft of its own. */
    v.object({ status: v.literal("ended") }),
    /** The text stays on the device: of a chat that is locked, temporary, on a computer or not the person's own, or typed in two organizations. */
    v.object({ status: v.literal("notKept") }),
    v.object({ reason: vOff, status: v.literal("off") }),
);

/** Room for one more: the oldest beyond the limits leave the server. They are deleted, not ended, so their devices keep them. */
const makeRoom = async (ctx: MutationCtx, userId: string, slot: string, open: ReadonlyArray<DraftRow>): Promise<void> => {
    if (slot === NEW_CHAT_SLOT) {
        const oldest = open.slice(MAX_NEW_CHAT_DRAFTS - 1);

        for (const row of oldest) {
            await ctx.db.delete("composerDrafts", row._id);
        }
    }

    // Past row-level security, which cannot count: the caller's own rows alone, and only how many.
    if ((await systemDb(ctx).composerDrafts.count({ state: "open", userId })) >= MAX_OPEN_DRAFTS) {
        const { page } = await ctx.db.composerDrafts.findMany({ limit: 1, orderBy: [{ expiresOn: "asc" }], where: { state: "open", userId } });

        for (const row of page) {
            await ctx.db.delete("composerDrafts", row._id);
        }
    }
};

/**
 * Saves a draft over the one it was typed on, and over no other. A text that holds a secret, or the token of one a client took out, is not
 * stored: the draft is marked `held` instead, and what was stored of it goes.
 */
export const saveDraft = authMutation
    .use(rateLimit("drafts/save"))
    .input({
        /**
         * The organization a draft for a new chat was begun in, as its device remembers it: the row that knew may be gone by that organization's
         * own switch. It can only refuse more, so a wrong one gives nobody anything.
         */
        begunIn: v.optional(v.string().max(MAX_LENGTH.id)),
        device: vDevice,
        draftFrom: v.optional(vDraftFrom),
        draftId: vId,
        /** The client found a secret in it and sends no text. */
        held: v.optional(v.literal(true)),
        left: v.optional(vLeft),
        /** The person chose this text over the other draft of the same chat, as they saw it. */
        replaces: v.optional(v.object({ draftId: vId, revision: v.number() })),
        revision: v.optional(v.number()),
        saveId: vId,
        slot: vSlot,
        text: v.optional(v.sensitive(v.string().max(MAX_DRAFT_CHARS))),
        unanswered: v.optional(vId),
    })
    .output(vSaved)
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const { device, draftFrom, draftId, left, replaces, revision, saveId, slot, unanswered } = args;

        assertOwnShard(userId);

        const place = await placeOfSlot(ctx, slot);
        const off = await offReason(ctx, place);
        const organizationId = organizationOf(place);

        if (off !== undefined) {
            // A second way for the removal to happen, should its job have been lost.
            if (off === "organization" && organizationId && (await unsentTextPolicy(ctx, userId, organizationId)) === "off") {
                await removeDraftsOfOrganization(ctx, userId, organizationId);
            }

            return { reason: off, status: "off" as const };
        }

        if (place.kind === "notKept") {
            return { status: "notKept" as const };
        }

        const text = args.text ?? "";
        const isHeld = args.held === true || secretSpans(text).length > 0 || secretTokenIds(text).length > 0;

        if (!isHeld && text === "") {
            throw new LunoraError("BAD_REQUEST", "An emptied draft is ended, not saved");
        }

        const found = await findDraft(ctx, userId, draftId);

        if (found?.state === "ended") {
            return { status: "ended" as const };
        }

        // Past its day it is gone for every reader, swept or not: nothing is there to be in conflict with.
        const isExpired = found !== null && found.expiresOn <= ctx.now;
        const stored = isExpired ? null : found;

        if (isExpired) {
            await ctx.db.delete("composerDrafts", found._id);
        }

        // A draft stays in the space it was begun in: typed on in another one, it is still under the rules of the first.
        const begunIn = found?.organizationId ?? (slot === NEW_CHAT_SLOT ? args.begunIn : undefined);

        if (begunIn !== undefined && begunIn !== organizationId) {
            const rule = await unsentTextPolicy(ctx, userId, begunIn);

            if (rule === "off") {
                await removeDraftsOfOrganization(ctx, userId, begunIn);
            }

            if (rule !== "allowed") {
                return { reason: "organization" as const, status: "off" as const };
            }

            // A row names one organization, so the switch of the other one would not reach what was typed there.
            if (organizationId !== undefined) {
                return { status: "notKept" as const };
            }
        }

        if (stored && !isBaseOf(stored, { revision, unanswered })) {
            // The same words typed or taken on both sides are no conflict, nor is the same save once more, which for a secret has no words.
            const isSame = isHeld ? stored.held === true && stored.saveId === saveId : (await readDraftBody(stored)) === text;

            return isSame ? { revision: stored.revision, status: "saved" as const } : { status: "conflict" as const };
        }

        const open = await openDrafts(ctx, userId, slot);
        const [other] = slot === NEW_CHAT_SLOT ? [] : open.filter((row) => row.draftId !== draftId);

        if (other) {
            if (replaces?.draftId !== other.draftId || replaces.revision !== other.revision) {
                return { status: "conflict" as const };
            }

            await endDraftRow(ctx, other, "replaced", replaces);
        }

        const written = {
            device,
            draftFrom,
            expiresOn: draftExpiry("open", ctx.now),
            held: isHeld ? (true as const) : undefined,
            left,
            organizationId: begunIn ?? organizationId,
            // A draft whose row is gone starts from the clock, past every revision a device may remember of it.
            revision: stored ? stored.revision + 1 : ctx.now,
            saveId,
            slot,
            state: "open" as const,
            text: isHeld ? undefined : await sealDraft(text),
            updatedAt: ctx.now,
        };

        if (stored) {
            await patchRow(ctx.db, "composerDrafts", stored, written);
        } else {
            await makeRoom(ctx, userId, slot, open);
            await ctx.db.insert("composerDrafts", { ...written, draftId, userId });
        }

        // The sweep that deletes it on its day visits only shards that were active lately, and nothing else of typing says so.
        await noteShardActivity(ctx, userId);

        ctx.log.event("drafts.save", { held: isHeld, isNew: stored === null });

        return { revision: written.revision, status: "saved" as const };
    });

/**
 * Ends a draft whose box the person emptied, whose message went out on a path that does not end it itself, or that they gave up for
 * another version. One another device has changed since stays, and the answer says so.
 */
export const endDraft = authMutation
    .use(rateLimit("drafts/save"))
    .input({ as: vDraftEnd, draftId: vId, revision: v.optional(v.number()), slot: vSlot, unanswered: v.optional(vId) })
    .output(v.object({ status: v.union(v.literal("conflict"), v.literal("ended"), v.literal("off")) }))
    .mutation(async ({ args: { as, draftId, revision, slot, unanswered }, ctx }) => {
        const { userId } = ctx.user;

        assertOwnShard(userId);

        const { isOn } = await readDraftChoice(ctx, userId);

        if (!DRAFT_SYNC || !isOn || (await callerSignInStanding(ctx)) !== "own") {
            return { status: "off" as const };
        }

        const row = await findDraft(ctx, userId, draftId);

        if (row === null) {
            await noteEndedDraft(ctx, { base: { revision, unanswered }, draftId, endedAs: as, slot, userId });
        }

        if (row?.state !== "open") {
            return { status: "ended" as const };
        }

        // One past its day is shown to nobody, so nobody could choose it.
        if (row.expiresOn > ctx.now && !isBaseOf(row, { revision, unanswered })) {
            return { status: "conflict" as const };
        }

        await endDraftRow(ctx, row, as, { revision, unanswered });

        return { status: "ended" as const };
    });

/** The person has read that their organization turned it off and their drafts left the server: no device says it again. */
export const acknowledgeDraftsRemoved = authMutation
    .use(rateLimit("drafts/save"))
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        if ((await callerSignInStanding(ctx)) !== "own") {
            throw new LunoraError("FORBIDDEN", "Only your own sign-in can confirm this");
        }

        await setDraftNotice(ctx, ctx.user.userId, undefined);

        return null;
    });

/**
 * Snapshot links: a reviewed, FROZEN, EXPIRING public copy of a chat's active path, as the alternative to the live public link.
 *
 * - `previewSnapshot` shows the owner exactly what a reader will see (redacted, files as placeholders, tool details only if asked) and a
 *   digest of it. `createSnapshot` rebuilds the same content and refuses (`CONFLICT`) if its digest is not the one reviewed, so a message
 *   that landed in between never rides along unreviewed.
 * - The copy is stored in `chatSnapshotBodies`; the row a reader finds by the token's SHA-256 is `chatSnapshots`, which carries the
 *   expiry and the audience. The live chat is not exposed by the link.
 * - `getSnapshot` is the one anonymous read. An unknown, expired, revoked, deleted-with-its-chat or wrong-audience token answers
 *   `null` alike, and expiry is decided on every read, not by the sweep.
 * - Who may make one: the chat's owner or an admin grantee, on a chat that is not locked, trashed, deleted, temporary or host-run.
 *   Both may list and revoke the links they made; the owner also the ones a grantee made on their chat.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { isOrgMember } from "../agent/org-share";
import { ONE_DAY_MS } from "../lib/constants";
import { authMutation, authQuery, publicAction, rateLimit } from "../lib/crpc";
import { getSessionUser } from "../lib/crpc-auth-helpers";
import { chatLogger } from "../lib/logger";
import { rateLimitGuard, shareLinkBucket } from "../lib/rate-limiter";
import { systemDb } from "../lib/rls/scope";
import { type StatementBudget, spend } from "../lib/statement-budget";
import { MAX_LENGTH } from "../lib/validators";
import { SNAPSHOT_MAX_PER_OWNER, SNAPSHOT_MAX_PER_THREAD } from "./lib/snapshot";
import { repairOverCapMakersPage, SNAPSHOT_REPAIR_BUDGET } from "./lib/snapshot-cap-repair";
import { buildSnapshotDraft, makerMayStillShare, notShareable, snapshotRefusal } from "./lib/snapshot-draft";
import { SNAPSHOT_ERROR_CODES } from "./lib/snapshot-error-codes";
import { snapshotCreateDeadline, snapshotCreateMayWrite } from "./lib/snapshot-lease";
import { findLiveSnapshot } from "./lib/snapshot-read";
import { claimMakerSlot, makerIsOverCap, reclaimOrphanSlotsPage } from "./lib/snapshot-slots";
import {
    deleteSnapshotRows,
    hashSnapshotToken,
    newSnapshotToken,
    SNAPSHOT_DELETES_PER_LINK,
    SNAPSHOT_REMOVAL_BATCH,
    SNAPSHOT_REMOVAL_DELETES,
    SNAPSHOT_TOKEN_MAX_LENGTH,
    snapshotsOfThread,
} from "./lib/snapshot-store";
import { vAudience, vSnapshotMessage } from "./lib/snapshot-validators";
import { recordSharingEvent } from "../sharing-history/record";

/** What an owner's list shows of a link: never the token (only its hash is kept, so a link cannot be shown again) and never the content. */
const vSnapshotListed = v.object({
    audience: vAudience,
    createdAt: v.number(),
    expiresAt: v.number(),
    id: v.string(),
    includesToolDetails: v.boolean(),
    messageCount: v.number(),
    threadId: v.string(),
    title: v.optional(v.string()),
});

const SNAPSHOT_EXPORT_PAGE = 50;

/**
 * The most links the owner's list reads of each kind (made, owned). A named ceiling well above the caps, not the cap itself: the caps
 * are enforced on create, but a list cut at the cap would leave a person over it (an old row, a race) unable to see, and so to revoke,
 * the rest. Revoking brings the remainder into view.
 */
const SNAPSHOT_LIST_CEILING = 500;

const vDays = v.union(v.literal(1), v.literal(7), v.literal(30));

const tooMany = (): LunoraError =>
    new LunoraError("BAD_REQUEST", "There are too many snapshot links. Revoke one first.", { data: { code: SNAPSHOT_ERROR_CODES.tooMany } });

/** A create that lost its race for a place to other creates of the same maker, more often than its few rounds allow, with places still free. */
const busy = (): LunoraError =>
    new LunoraError("CONFLICT", "Other snapshot links were being made at the same time. Try again.", { data: { code: SNAPSHOT_ERROR_CODES.busy } });

/** What a create has written so far, each row once it is in. */
interface CreatedRows {
    bodyId?: Id<"chatSnapshotBodies">;
    id?: Id<"chatSnapshots">;
    slotId?: Id<"chatSnapshotSlots">;
}

/**
 * Takes back what a create that failed had written: the row (with its body and place) in the order that leaves nothing unreachable, or,
 * when no link was written, the body and the place, each tried on its own (nothing names them, so neither is the other's record). It
 * never throws: the create's own error is what the caller must see (a lapsed deadline is the retryable `SNAPSHOT_BUSY`), and a
 * cleanup that failed leaves its rows for the expiry sweep, or for a revoke when the link is there. Only counts are logged.
 */
const backOutCreate = async (context: Pick<MutationCtx, "db">, made: CreatedRows): Promise<void> => {
    if (made.id !== undefined && made.bodyId !== undefined) {
        try {
            await deleteSnapshotRows(context, [{ _id: made.id, bodyId: made.bodyId, ...(made.slotId !== undefined && { slotId: made.slotId }) }]);
        } catch {
            chatLogger.warn("snapshot create: back-out failed, the link is left for a revoke", { linked: 1 });
        }

        return;
    }

    const db = systemDb(context);
    let left = 0;

    if (made.bodyId !== undefined) {
        try {
            await db.delete("chatSnapshotBodies", made.bodyId);
        } catch {
            left += 1;
        }
    }

    if (made.slotId !== undefined) {
        try {
            await db.delete("chatSnapshotSlots", made.slotId);
        } catch {
            left += 1;
        }
    }

    if (left > 0) {
        chatLogger.warn("snapshot create: back-out failed, the rows are left for the expiry sweep", { left, linked: 0 });
    }
};

const vDraft = v.object({
    canUseOrganization: v.boolean(),
    digest: v.string(),
    messages: v.array(vSnapshotMessage),
    organizationId: v.optional(v.string()),
    ownerId: v.string(),
    title: v.optional(v.string()),
});

/** The draft as an internal query, for `createSnapshot` (a mutation reads through it, as `toggleThreadVisibility` reads access). */
export const readDraft = internalQuery
    .input({ includeToolDetails: v.boolean(), threadId: v.id("threads"), userId: v.string().max(MAX_LENGTH.id) })
    .output(vDraft)
    .query(async ({ args, ctx: context }) => await buildSnapshotDraft(context, args));

/** The create's last look at the maker's access (`lib/snapshot-draft.ts#makerMayStillShare`), once its rows are in. */
export const makerMayShare = internalQuery
    .input({ organizationId: v.optional(v.string().max(MAX_LENGTH.id)), threadId: v.id("threads"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args, ctx: context }) => await makerMayStillShare(context, args));

/**
 * What the owner reviews before creating: every message a reader will see and the digest to send back. Nothing of the chat's owner or
 * organization leaves here beyond whether the organization audience is open to the caller and, only then (the caller and the owner are
 * both members, so it is theirs to know), which organization it is: the one the review names and the digest is bound to.
 */
export const previewSnapshot = authQuery
    .input({ includeToolDetails: v.boolean(), threadId: v.id("threads") })
    .output(
        v.object({
            canUseOrganization: v.boolean(),
            digest: v.string(),
            messages: v.array(vSnapshotMessage),
            organizationId: v.optional(v.string()),
            title: v.optional(v.string()),
        }),
    )
    .query(async ({ args, ctx: context }) => {
        const { canUseOrganization, digest, messages, organizationId, title } = await buildSnapshotDraft(context, { ...args, userId: context.user.userId });

        return {
            canUseOrganization,
            digest,
            messages,
            ...(canUseOrganization && organizationId !== undefined && { organizationId }),
            ...(title !== undefined && { title }),
        };
    });

export const createSnapshot = authMutation
    .use(rateLimit("sharing/create"))
    .input({
        audience: vAudience,
        days: vDays,
        digest: v.string().max(MAX_LENGTH.short),
        includeToolDetails: v.boolean(),
        threadId: v.id("threads"),
    })
    .output(v.object({ expiresAt: v.number(), id: v.string(), token: v.string() }))
    .mutation(async ({ args, ctx: context }) => {
        const { impersonatedBy, userId } = context.user;

        // A public link is the person's own act: an admin acting as them makes none.
        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A snapshot cannot be shared while impersonating");
        }

        // Taken before the draft reads the erasing marker: a create that sees none began before the marker, so this deadline is no later than
        // the marker's time plus the lease, and the erasure waits that long before its last drain (`lib/snapshot-lease.ts`). Nothing is
        // written past it.
        const deadline = snapshotCreateDeadline();
        const mayWrite = (): void => {
            if (!snapshotCreateMayWrite(deadline)) {
                throw busy();
            }
        };

        const draft = await context.runQuery(internal.chat.snapshots.readDraft, {
            includeToolDetails: args.includeToolDetails,
            threadId: args.threadId,
            userId,
        });

        if (draft.digest !== args.digest) {
            throw new LunoraError("CONFLICT", "This chat changed since you reviewed it. Review it again.");
        }

        if (args.audience === "organization" && (!draft.canUseOrganization || draft.organizationId === undefined)) {
            throw notShareable("This chat is not in an organization you belong to.");
        }

        const db = systemDb(context);
        // Unexpired rows only, in the query: expired ones still waiting for the sweep must neither fill the page nor count against the caps.
        // The chat's and its owner's caps are counted: every create naming the chat runs on its owner's shard, where creates are
        // serialized. The maker's is not (an admin grantee's creates on different owners' chats run on different shards, and their links
        // count against the maker, not the other owners, or a person could hold more links than their list can show and revoke), so it
        // is held by places the store refuses to hand out twice (`chat/lib/snapshot-slots.ts`), not counted.
        const [ownerRows, threadRows] = await Promise.all([
            db.chatSnapshots.findMany({
                consistency: "primary",
                limit: SNAPSHOT_MAX_PER_OWNER,
                where: { expiresAt: { gt: context.now }, ownerId: draft.ownerId },
            }),
            db.chatSnapshots.findMany({
                consistency: "primary",
                limit: SNAPSHOT_MAX_PER_THREAD,
                where: { expiresAt: { gt: context.now }, threadId: args.threadId },
            }),
        ]);

        if (ownerRows.page.length >= SNAPSHOT_MAX_PER_OWNER || threadRows.page.length >= SNAPSHOT_MAX_PER_THREAD) {
            throw tooMany();
        }

        const token = newSnapshotToken();
        const expiresAt = context.now + args.days * ONE_DAY_MS;
        const tokenHash = await hashSnapshotToken(token);
        const made: CreatedRows = {};

        // The place, the body and the row are `.global()` statements with no transaction between them: whatever fails after the first is in
        // must take back what is there, or its place, its messages or its row stay where no revoke, sweep or erasure starts from.
        try {
            const claim = await claimMakerSlot(context, userId, expiresAt, mayWrite);

            if (claim.kind === "full") {
                throw tooMany();
            }

            if (claim.kind === "busy") {
                throw busy();
            }

            made.slotId = claim.id;
            mayWrite();
            made.bodyId = await db.insert("chatSnapshotBodies", { createdBy: userId, expiresAt, messages: draft.messages, ownerId: draft.ownerId });
            mayWrite();
            made.id = await db.insert("chatSnapshots", {
                audience: args.audience,
                bodyId: made.bodyId,
                createdAt: context.now,
                createdBy: userId,
                expiresAt,
                includesToolDetails: args.includeToolDetails,
                messageCount: draft.messages.length,
                ...(args.audience === "organization" && { organizationId: draft.organizationId }),
                ownerId: draft.ownerId,
                slotId: made.slotId,
                threadId: args.threadId,
                ...(draft.title !== undefined && { title: draft.title }),
                tokenHash,
            });

            // There is no lock between this create and an account's erasure, which marks the account (`isErasing`), removes the maker's grant
            // on the chat and then drains the snapshot rows made by or on the account. A create that passed the draft's check before the
            // mark and inserted after a scan of the drain could leave rows naming an erased account. Two things hold that: no insert above
            // runs past the create's deadline, which the erasure waits out before its last drain (`lib/snapshot-lease.ts`), so a create that
            // dies at any point leaves rows that drain takes by the ids they carry; and asking again now, with the rows in, sees the mark or
            // the removed grant when one has come (and backs the rows out, answering that admin access is required whichever it was). An
            // organization link is asked the same for the maker's membership: it is what let them offer that audience.
            // The cap is asked again at commitment, for the links that take no place: a guest merge that landed after this create read the
            // maker's links adds some, and the create must not leave the maker over the cap because the merge came in between.
            if (await makerIsOverCap(context, userId)) {
                throw tooMany();
            }

            const organizationId = args.audience === "organization" ? draft.organizationId : undefined;

            if (
                !(await context.runQuery(internal.chat.snapshots.makerMayShare, {
                    ...(organizationId !== undefined && { organizationId }),
                    threadId: args.threadId,
                    userId,
                }))
            ) {
                throw new LunoraError("FORBIDDEN", "Admin access required to share a snapshot of this chat");
            }

            // The history row, last, inside the back-out: a link whose row could not be written is taken back, never left without it. Under the
            // create's deadline too, so no row naming the maker is written after an erasure's last drain. Ids only: never the token or its hash.
            mayWrite();
            await recordSharingEvent(context, {
                actorId: userId,
                itemId: args.threadId,
                itemKind: "thread",
                kind: "thread.snapshot_created",
                ownerId: draft.ownerId,
            });
        } catch (error) {
            await backOutCreate(context, made);

            throw error;
        }

        context.log.event("chat.create_snapshot", {
            audience: args.audience,
            days: args.days,
            includesToolDetails: args.includeToolDetails,
            messages: draft.messages.length,
        });

        return { expiresAt, id: made.id as string, token };
    });

/**
 * The live links the caller made or owns, newest first, with no token and no content. Each kind is read up to
 * {@link SNAPSHOT_LIST_CEILING}, far above the {@link SNAPSHOT_MAX_PER_OWNER} cap `createSnapshot` holds them to, so a person past the
 * cap can still see every link and revoke them.
 */
export const listSnapshots = authQuery
    .input({})
    .output(v.array(vSnapshotListed))
    .query(async ({ ctx: context }) => {
        const { userId } = context.user;
        const db = systemDb(context);
        const [made, owned] = await Promise.all([
            db.chatSnapshots.findMany({ limit: SNAPSHOT_LIST_CEILING, where: { createdBy: userId, expiresAt: { gt: context.now } } }),
            db.chatSnapshots.findMany({ limit: SNAPSHOT_LIST_CEILING, where: { expiresAt: { gt: context.now }, ownerId: userId } }),
        ]);
        const byId = new Map<string, Doc<"chatSnapshots">>();

        for (const row of [...made.page, ...owned.page]) {
            byId.set(row._id as string, row);
        }

        return [...byId.values()]
            .toSorted((a, b) => b.createdAt - a.createdAt)
            .map((row) => {
                return {
                    audience: row.audience,
                    createdAt: row.createdAt,
                    expiresAt: row.expiresAt,
                    id: row._id as string,
                    includesToolDetails: row.includesToolDetails,
                    messageCount: row.messageCount,
                    threadId: row.threadId as string,
                    ...(row.title !== undefined && { title: row.title }),
                };
            });
    });

export const revokeSnapshot = authMutation
    .use(rateLimit("sharing/update"))
    .input({ snapshotId: v.id("chatSnapshots") })
    .output(v.null())
    .mutation(async ({ args, ctx: context }) => {
        const { impersonatedBy, userId } = context.user;

        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A snapshot cannot be revoked while impersonating");
        }

        const row = await systemDb(context).chatSnapshots.findFirst({ consistency: "primary", where: { _id: args.snapshotId } });

        // Another person's link is no more findable than a missing one.
        if (!row || (row.ownerId !== userId && row.createdBy !== userId)) {
            throw new LunoraError("NOT_FOUND", "Snapshot not found");
        }

        await deleteSnapshotRows(context, [row]);
        await recordSharingEvent(context, {
            actorId: userId,
            itemId: row.threadId,
            itemKind: "thread",
            kind: "thread.snapshot_revoked",
            ownerId: row.ownerId,
        });

        context.log.event("chat.revoke_snapshot", {});

        return null;
    });

const vReadable = v.union(
    v.object({
        audience: vAudience,
        bodyId: v.id("chatSnapshotBodies"),
        createdAt: v.number(),
        expiresAt: v.number(),
        ownerId: v.string(),
        threadId: v.id("threads"),
        title: v.optional(v.string()),
    }),
    v.null(),
);

/**
 * The anonymous read's first half: the row by the token's hash, past expiry and audience. Read on the primary, so a revoke is
 * effective on the next request. `viewerId` comes from the action's own session, never from a client.
 */
export const resolveSnapshot = internalQuery
    .input({ tokenHash: v.sensitive(v.string().max(MAX_LENGTH.short)), viewerId: v.optional(v.string().max(MAX_LENGTH.id)) })
    .output(vReadable)
    .query(async ({ args, ctx: context }) => {
        const row = await systemDb(context).chatSnapshots.findFirst({ consistency: "primary", where: { tokenHash: args.tokenHash } });

        if (!row || row.expiresAt <= context.now) {
            return null;
        }

        // As a chat shared with its organization: the reader AND the chat's owner are both still members, read now. An owner who left
        // takes the link with them.
        if (
            row.audience === "organization" &&
            (args.viewerId === undefined ||
                row.organizationId === undefined ||
                !(await isOrgMember(context, row.organizationId, args.viewerId, { primary: true })) ||
                !(await isOrgMember(context, row.organizationId, row.ownerId, { primary: true })))
        ) {
            return null;
        }

        return {
            audience: row.audience,
            bodyId: row.bodyId,
            createdAt: row.createdAt,
            expiresAt: row.expiresAt,
            ownerId: row.ownerId,
            threadId: row.threadId,
            ...(row.title !== undefined && { title: row.title }),
        };
    });

/**
 * ON THE CHAT'S SHARD: whether a link made at `createdAt` may still show the chat. The chat must be one a link may show (not locked,
 * trashed, being deleted, gone or temporary), AND the link must have been made after the last time its sharing ended
 * (`threads.snapshotsEndedAt`, stamped by the lock, trash and make-temporary writes): a chat unlocked or restored since is shareable
 * again, but the links of the earlier stretch stay dead, whether or not the removal job has run.
 */
export const threadStillShareable = internalQuery
    .input({ createdAt: v.number(), threadId: v.id("threads") })
    .output(v.boolean())
    .query(async ({ args, ctx: context }) => {
        const thread = await systemDb(context).get("threads", args.threadId);

        return thread !== null && snapshotRefusal(thread) === null && (thread.snapshotsEndedAt === undefined || args.createdAt > thread.snapshotsEndedAt);
    });

export const readSnapshotBody = internalQuery
    .input({ bodyId: v.id("chatSnapshotBodies") })
    .output(v.union(v.array(vSnapshotMessage), v.null()))
    .query(async ({ args, ctx: context }) => {
        const body = await systemDb(context).chatSnapshotBodies.findFirst({ consistency: "primary", where: { _id: args.bodyId } });

        return body?.messages ?? null;
    });

const vSnapshotPage = v.object({
    audience: vAudience,
    createdAt: v.number(),
    expiresAt: v.number(),
    messages: v.array(vSnapshotMessage),
    /** The chat's own id, only for the viewer who owns it (the page offers Create branch instead of a copy); absent for everyone else. */
    ownThreadId: v.optional(v.id("threads")),
    title: v.optional(v.string()),
});

/**
 * The anonymous read of `/snapshot/$token`. Nothing but the frozen messages, the title and the two dates leaves: no owner or chat
 * id, system prompt, model or private field, except that the chat's own owner, signed in, is told the chat's id (the same test as
 * `copySnapshot`'s `own`, so the page can offer Create branch up front). Every refusal is `null`, so a dead link tells its owner nothing.
 */
export const getSnapshot = publicAction
    .input({ token: v.sensitive(v.string().max(MAX_LENGTH.short)) })
    .use(rateLimit("share/view"))
    .output(v.from(v.union(vSnapshotPage, v.null())))
    .action(async ({ args: { token }, ctx: context }) => {
        if (token.length === 0 || token.length > SNAPSHOT_TOKEN_MAX_LENGTH) {
            return null;
        }

        // Signed in or not: an organization link needs to know who asks. A visitor with no session is `null`; a failed read is an error
        // (the page shows its error state), never "not signed in", or a member with a valid link would be told it is unavailable.
        const viewer = await getSessionUser(context as never);
        const found = await findLiveSnapshot(context, token, viewer?.userId);

        if (!found) {
            context.log.event("chat.get_snapshot", { found: false });

            return null;
        }

        // Per-link bucket, once the link is known to be live AND shows its chat: a rate-limit row is written only for a real link, and an
        // ended link answers `null` however busy it was, as an unknown token does.
        await rateLimitGuard({ ...context, identifier: await shareLinkBucket(token), rateLimitKey: "share/view", user: null } as never);

        const messages = await context.runQuery(internal.chat.snapshots.readSnapshotBody, { bodyId: found.bodyId });

        context.log.event("chat.get_snapshot", { found: messages !== null });

        if (!messages) {
            return null;
        }

        return {
            audience: found.audience,
            createdAt: found.createdAt,
            expiresAt: found.expiresAt,
            messages,
            // Only for the chat's own owner, and only here, after the link is known to be live: the same test `copySnapshot` refuses on.
            ...(found.ownerId === viewer?.userId && { ownThreadId: found.threadId }),
            ...(found.title !== undefined && { title: found.title }),
        };
    });

/**
 * Reclaims the snapshots of a chat whose sharing ended at `endedAt` (locked, trashed, deleted or made temporary): only links made at
 * or before it, so one made after the chat was restored or unlocked and shared again is never touched, on any page
 * (`lib/snapshot-store.ts#scheduleEndSnapshotsForThread`).
 */
export const endThreadSnapshots = internalMutation
    .input({ endedAt: v.number(), threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx: context }) => {
        const rows = await snapshotsOfThread(context, args.threadId, args.endedAt);

        await deleteSnapshotRows(context, rows.slice(0, SNAPSHOT_REMOVAL_BATCH));

        // A longer page than the batch has left more (a chat holds at most `SNAPSHOT_MAX_PER_THREAD` live links, and expired ones the sweep
        // has not taken come on top): the next page is its own job, with the same cutoff.
        if (rows.length > SNAPSHOT_REMOVAL_BATCH) {
            await context.scheduler.runAfter(0, internal.chat.snapshots.endThreadSnapshots, { endedAt: args.endedAt, threadId: args.threadId });
        }

        return null;
    });

/**
 * Rows past their expiry, reclaimed on the cron tick (reads already refuse them). Also the bodies and the places past their own expiry
 * that no link row reaches (a create that stopped between its inserts): a body's and a place's expiry is its link's, so one past it is
 * dead whatever else holds.
 */
export const sweepExpiredSnapshots = internalMutation
    .input({})
    .output(v.number())
    .mutation(async ({ ctx: context }) => {
        const db = systemDb(context);
        const { page } = await db.chatSnapshots.findMany({
            consistency: "primary",
            limit: SNAPSHOT_REMOVAL_BATCH,
            where: { expiresAt: { lt: context.now } },
        });

        await deleteSnapshotRows(context, page);

        // What the links leave of the call's delete budget (`SNAPSHOT_DELETES_PER_LINK` a link) goes to bodies, then places, one
        // delete each. A body is read whole, up to `SNAPSHOT_MAX_BYTES` of messages, so a call reads no more of them than one batch of links.
        // The budget is counted in deletes (each is a read and a write deployed), the unit `SNAPSHOT_REMOVAL_DELETES` is in.
        const budget: StatementBudget = { left: SNAPSHOT_REMOVAL_DELETES - page.length * SNAPSHOT_DELETES_PER_LINK };
        const bodyRoom = Math.min(budget.left, SNAPSHOT_REMOVAL_BATCH);
        const bodies =
            bodyRoom > 0
                ? await db.chatSnapshotBodies.findMany({ consistency: "primary", limit: bodyRoom, where: { expiresAt: { lt: context.now } } })
                : { page: [] };

        for (const body of bodies.page) {
            spend(budget);
            await db.delete("chatSnapshotBodies", body._id);
        }

        const bodiesFilled = bodyRoom > 0 && bodies.page.length === bodyRoom;
        const slotRoom = budget.left;
        const slots =
            slotRoom > 0
                ? await db.chatSnapshotSlots.findMany({ consistency: "primary", limit: slotRoom, where: { expiresAt: { lt: context.now } } })
                : { page: [] };

        for (const slot of slots.page) {
            spend(budget);
            await db.delete("chatSnapshotSlots", slot._id);
        }

        if (page.length === SNAPSHOT_REMOVAL_BATCH || bodiesFilled || (slotRoom > 0 && slots.page.length === slotRoom)) {
            await context.scheduler.runAfter(0, internal.chat.snapshots.sweepExpiredSnapshots, {});
        }

        return page.length + bodies.page.length + slots.page.length;
    });

/**
 * The places no link names, reclaimed a page at a time (`lib/snapshot-slots.ts#reclaimOrphanSlotsPage`): the ones a create left when it died
 * before its link, and the ones a rollback to a build that knows no places leaves when it removes the links. A place within its create's
 * deadline is never taken. The next page is its own run with the cursor in its arguments, as the other daily sweeps chain: a chain that
 * breaks is started again from the first page by the next daily run, and a place it reclaimed is gone, so nothing is repeated or skipped.
 * The first page also starts the cap repair (`repairSnapshotMakerCaps`).
 */
export const sweepOrphanSnapshotSlots = internalMutation
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), deleted: v.number() }))
    .mutation(async ({ args, ctx: context }) => {
        const result = await reclaimOrphanSlotsPage(context, args.cursor ?? null);

        if (result.cursor !== null) {
            await context.scheduler.runAfter(0, internal.chat.snapshots.sweepOrphanSnapshotSlots, { cursor: result.cursor });
        }

        // The daily pass also starts the cap repair, once, from the first page: its own chain, so the places this page frees and the
        // repair's statements are never one invocation's budget, and a chain of either that breaks is started whole by the next day's run.
        if (args.cursor === undefined) {
            await context.scheduler.runAfter(0, internal.chat.snapshots.repairSnapshotMakerCaps, {});
        }

        return result;
    });

/**
 * Brings a maker that a rollout left above the cap of live links back to it (`lib/snapshot-cap-repair.ts`): a page of the placeless live
 * links, the makers they name, and for each at or above the cap the oldest surplus revoked and a free place given to a link without one.
 * Its own run with the cursor in its arguments, started by the daily orphan sweep and chaining itself while there is more; one page is
 * charged at most `SNAPSHOT_REPAIR_BUDGET` of the invocation's 50 `.global()` statements.
 */
export const repairSnapshotMakerCaps = internalMutation
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), more: v.boolean(), placed: v.number(), revoked: v.number() }))
    .mutation(async ({ args, ctx: context }) => {
        const result = await repairOverCapMakersPage(context, args.cursor ?? null, { left: SNAPSHOT_REPAIR_BUDGET });

        if (result.more) {
            await context.scheduler.runAfter(0, internal.chat.snapshots.repairSnapshotMakerCaps, result.cursor === null ? {} : { cursor: result.cursor });
        }

        return result;
    });

/**
 * One page of the links the user made on OTHER people's chats (an admin grantee's), for the data export (`gdpr/steps.ts#collectMadeSnapshots`):
 * what the maker did, not what the chat holds. Each is its id, the chat's id, the audience, when it was made and lapses, how many messages
 * and whether tool details are in it. Never the token's hash, the frozen messages or the chat's title: the transcript is the owner's data
 * and is in the owner's export. The links on the user's own chats are in `listSnapshotsForExport`. Expired rows still waiting for the
 * sweep are the maker's data too.
 */
export const listMadeSnapshotsForExport = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(
                v.object({
                    audience: vAudience,
                    createdAt: v.number(),
                    expiresAt: v.number(),
                    id: v.string(),
                    includesToolDetails: v.boolean(),
                    messageCount: v.number(),
                    threadId: v.string(),
                }),
            ),
        }),
    )
    .query(async ({ args, ctx: context }) => {
        const result = await systemDb(context).chatSnapshots.findMany({
            consistency: "primary",
            cursor: args.cursor,
            limit: SNAPSHOT_EXPORT_PAGE,
            orderBy: [{ _id: "asc" }],
            where: { createdBy: args.userId },
        });

        return {
            continueCursor: result.continueCursor,
            isDone: result.isDone,
            // A link on the maker's own chat is in the conversation it belongs to.
            page: result.page
                .filter((row) => row.ownerId !== args.userId)
                .map((row) => {
                    return {
                        audience: row.audience,
                        createdAt: row.createdAt,
                        expiresAt: row.expiresAt,
                        id: row._id as string,
                        includesToolDetails: row.includesToolDetails,
                        messageCount: row.messageCount,
                        threadId: row.threadId as string,
                    };
                }),
        };
    });

/**
 * One page of the places the user holds in their cap of snapshot links (`chatSnapshotSlots`), for the data export
 * (`gdpr/steps.ts#collectSnapshotPlaces`): the place's number, when it was claimed and when it lapses. A place a create claimed and then
 * never used has no link to be exported with, so this is where the maker's export holds it. Never a token, a hash, the chat or any
 * content; a place is the maker's wherever the link it was claimed for lives.
 */
export const listSnapshotSlotsForExport = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(v.object({ claimedAt: v.number(), expiresAt: v.number(), id: v.string(), slot: v.number() })),
        }),
    )
    .query(async ({ args, ctx: context }) => {
        const result = await systemDb(context).chatSnapshotSlots.findMany({
            consistency: "primary",
            cursor: args.cursor,
            limit: SNAPSHOT_EXPORT_PAGE,
            orderBy: [{ _id: "asc" }],
            where: { createdBy: args.userId },
        });

        return {
            continueCursor: result.continueCursor,
            isDone: result.isDone,
            page: result.page.map((row) => {
                return { claimedAt: row.claimedAt, expiresAt: row.expiresAt, id: row._id as string, slot: row.slot };
            }),
        };
    });

/**
 * One page of the snapshot links on the user's own chats for the data export (`gdpr/steps.ts#collectConversations`), read by owner so the
 * export makes one `.global()` read per page and not one per chat: when each was made and lapses, and the `bodyId` the export reads the
 * frozen content by, within its own byte budget (`gdpr/steps.ts#collectConversations`). Never the token's hash. Expired rows still waiting
 * for the sweep are the owner's data too.
 */
export const listSnapshotsForExport = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(
                v.object({
                    audience: vAudience,
                    bodyId: v.id("chatSnapshotBodies"),
                    createdAt: v.number(),
                    expiresAt: v.number(),
                    includesToolDetails: v.boolean(),
                    messageCount: v.number(),
                    threadId: v.string(),
                    title: v.optional(v.string()),
                }),
            ),
        }),
    )
    .query(async ({ args, ctx: context }) => {
        const result = await systemDb(context).chatSnapshots.findMany({
            consistency: "primary",
            cursor: args.cursor,
            limit: SNAPSHOT_EXPORT_PAGE,
            orderBy: [{ _id: "asc" }],
            where: { ownerId: args.userId },
        });

        return {
            continueCursor: result.continueCursor,
            isDone: result.isDone,
            page: result.page.map((row) => {
                return {
                    audience: row.audience,
                    bodyId: row.bodyId,
                    createdAt: row.createdAt,
                    expiresAt: row.expiresAt,
                    includesToolDetails: row.includesToolDetails,
                    messageCount: row.messageCount,
                    threadId: row.threadId as string,
                    ...(row.title !== undefined && { title: row.title }),
                };
            }),
        };
    });

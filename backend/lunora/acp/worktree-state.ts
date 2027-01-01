/**
 * What a paired computer asks about the worktrees it keeps for its threads, and what it reports back (`POST /hosts/worktree-state`, `acp/http.ts`).
 *
 * The computer removes a worktree only after its chat has been archived or deleted for a while, and it decides that itself (it alone can see whether
 * the folder holds unsaved work). This file answers the one question it cannot answer alone: where is the chat of this worktree now. The answer
 * is a state and the time the chat reached it, per worktree id, and nothing else: no title, path, branch or message.
 *
 * - `active`: the chat is live (or was archived and has been opened again), so nothing is removed.
 * - `archived` / `deleted`: the chat was archived, or moved to the trash or deleted for good, at `since`.
 * - `unknown`: no chat of this account is known by that id, more than one is, or the record is incomplete. The computer NEVER removes on it.
 *
 * The id is resolved only through rows THIS device reported (`by_deviceId_worktreeId`), never through anything the caller names, and only for
 * the device's own owner. A computer's report says what it did with a worktree (`kept`, `removed`) so the chat's header can say so.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { checkRateLimit } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { WORKTREE_STATE_MAX_IDS } from "./lib/constants";
import { onRetiredWorktreeRemoved } from "./lib/retire";
import { forgetWorktreeGone, worktreeGoneAt } from "./lib/worktree-gone";
import { verifyDeviceRequest } from "./lib/verify-device";

/** The sessions of one worktree read per page: a chat has one per agent switch or `/clear`, and a worktree is the chat's alone. */
const SESSIONS_PER_WORKTREE = 20;

/** The pages a question reads before it gives up on telling whose worktree this is (100 sessions: far more than a chat has). */
const ANSWER_PAGES = 5;

const WORKTREE_ID = /^[\da-f]{8}$/u;

const vWorktreeAnswer = v.object({
    id: v.string().max(MAX_LENGTH.id),
    since: v.optional(v.number()),
    state: v.union(v.literal("active"), v.literal("archived"), v.literal("deleted"), v.literal("unknown")),
});

type WorktreeAnswer = Infer<typeof vWorktreeAnswer>;

/** Verifies a signed question or report: the device is live and the payload names it, under the `worktree_state` domain and a fresh time. */
export const verifyWorktreeStatePost = internalQuery
    .input({ deviceId: v.string().max(MAX_LENGTH.id), now: v.number(), payload: v.string().max(MAX_LENGTH.document), signature: v.string().max(128) })
    .output(v.union(v.null(), v.object({ seen: v.boolean(), userId: v.string() })))
    .query(async ({ args, ctx }) => {
        const verified = await verifyDeviceRequest(ctx, { ...args, domain: "worktree_state" });

        return verified ? { seen: verified.seen, userId: verified.userId } : null;
    });

/**
 * The sessions of one worktree of this device, for its owner only, newest first, and whether that is ALL of them: a set that was cut short
 * (more pages than `pages`) says nothing sure about whose worktree this is, so a caller that decides on it treats it as unknown.
 */
const sessionsOf = async (
    ctx: Pick<MutationCtx, "db">,
    device: Doc<"devices">,
    id: string,
    pages: number,
): Promise<{ complete: boolean; sessions: Doc<"acpSessions">[] }> => {
    const sessions: Doc<"acpSessions">[] = [];
    let cursor: string | undefined;

    for (let read = 0; read < pages; read += 1) {
        const { continueCursor, isDone, page } = await ctx.db.acpSessions.findMany({
            cursor,
            limit: SESSIONS_PER_WORKTREE,
            orderBy: [{ _creationTime: "desc" }],
            where: { deviceId: device._id, worktreeId: id },
        });

        sessions.push(...page.filter((session) => session.userId === device.userId));

        if (isDone) {
            return { complete: true, sessions };
        }

        cursor = continueCursor ?? undefined;
    }

    return { complete: false, sessions };
};

const answerFor = async (ctx: Pick<MutationCtx, "db">, device: Doc<"devices">, id: string): Promise<WorktreeAnswer> => {
    const unknown: WorktreeAnswer = { id, state: "unknown" };

    if (!WORKTREE_ID.test(id)) {
        return unknown;
    }

    const { complete, sessions } = await sessionsOf(ctx, device, id, ANSWER_PAGES);
    const [first] = sessions;

    // Sessions that were not all read could belong to another chat than the ones that were: nothing is known of this worktree.
    if (!complete) {
        return unknown;
    }

    // Two chats under one id (a collision of the short id) cannot be told apart: nothing is removed for either.
    if (sessions.some((session) => session.threadId !== first?.threadId)) {
        return unknown;
    }

    const thread = first === undefined ? null : await ctx.db.threads.findFirst({ where: { _id: first.threadId } });

    // No chat row: it was deleted for good, and only the record the delete left says so; a worktree no record names is not linked to a chat.
    if (thread === null) {
        const gone = await worktreeGoneAt(ctx, device._id as string, id, device.userId);

        return gone === null ? unknown : { id, since: gone, state: "deleted" };
    }

    if (thread.userId !== device.userId) {
        return unknown;
    }

    if (thread.deleted === true || thread.deletingAt !== undefined) {
        const since = thread.deletedAt ?? thread.deletingAt;

        return since === undefined ? unknown : { id, since, state: "deleted" };
    }

    if (thread.status === "archived") {
        // `archivedAt` is kept when a chat is reopened, so the status, not the time, says whether it is archived now.
        return thread.archivedAt === undefined ? unknown : { id, since: thread.archivedAt, state: "archived" };
    }

    // A chat that is live again: a worktree marked kept for unsaved work is in use, and says so.
    const kept = sessions.filter((session) => session.worktreeState === "kept");

    for (const session of kept) {
        await ctx.db.patch("acpSessions", session._id, { worktreeState: "active" });
    }

    return { id, state: "active" };
};

/**
 * The verified device, or why not: its per-device budget is spent first (keyed by the VERIFIED device, so a forged question cannot spend a victim's),
 * and one that is gone or has no secret any more is refused.
 */
const liveDevice = async (ctx: Pick<MutationCtx, "db">, deviceId: string): Promise<Doc<"devices"> | "limited" | "refused"> => {
    const limited = await checkRateLimit(ctx, "hosts/worktree-state", { key: deviceId });

    if (!limited.ok) {
        return "limited";
    }

    const id = ctx.db.normalizeId("devices", deviceId);
    const device = id ? await ctx.db.devices.findFirst({ where: { _id: id } }) : null;

    return device?.encryptedSecret ? device : "refused";
};

const vDeviceArgs = { deviceId: v.string().max(MAX_LENGTH.id) };

/** The state of the chats of up to {@link WORKTREE_STATE_MAX_IDS} worktrees of one verified device. */
export const answerWorktreeState = internalMutation
    .input({ ...vDeviceArgs, ids: v.array(v.string().max(MAX_LENGTH.id)).max(WORKTREE_STATE_MAX_IDS) })
    .output(
        v.union(
            v.object({ answers: v.array(vWorktreeAnswer), outcome: v.literal("answered") }),
            v.object({ outcome: v.literal("limited") }),
            v.object({ outcome: v.literal("refused") }),
        ),
    )
    .mutation(async ({ args, ctx }) => {
        const device = await liveDevice(ctx, args.deviceId);

        if (typeof device === "string") {
            return { outcome: device };
        }

        const answers: WorktreeAnswer[] = [];

        const distinct = new Set(args.ids);

        for (const id of distinct) {
            answers.push(await answerFor(ctx, device, id));
        }

        return { answers, outcome: "answered" as const };
    });

/**
 * What the computer did with a worktree: kept it (unsaved work), or removed it. Written onto the sessions of that worktree of THIS device that
 * are not still starting: a session started after the removal is a new one that makes the folder again, and its own open says `active`. A
 * worktree that was never made (`failed`) or never reported is left alone. A removal also drops the record of a deleted chat, which has done its work.
 */
export const recordWorktreeOutcomes = internalMutation
    .input({
        ...vDeviceArgs,
        // `branch` and `commit`: where the work of a removed one is, both or neither, already judged by the route.
        outcomes: v
            .array(
                v.object({
                    branch: v.optional(v.string().max(100)),
                    commit: v.optional(v.string().max(64)),
                    id: v.string().max(MAX_LENGTH.id),
                    state: v.union(v.literal("kept"), v.literal("removed")),
                }),
            )
            .max(WORKTREE_STATE_MAX_IDS),
    })
    .output(v.union(v.object({ outcome: v.literal("recorded") }), v.object({ outcome: v.literal("limited") }), v.object({ outcome: v.literal("refused") })))
    .mutation(async ({ args, ctx }) => {
        const device = await liveDevice(ctx, args.deviceId);

        if (typeof device === "string") {
            return { outcome: device };
        }

        for (const { branch, commit, id, state } of args.outcomes) {
            if (!WORKTREE_ID.test(id)) {
                continue;
            }

            // The newest sessions are the ones a chat's header shows: one page of them is enough.
            const { sessions } = await sessionsOf(ctx, device, id, 1);

            for (const session of sessions) {
                const marked = session.worktreeState !== undefined && session.worktreeState !== "failed";

                if (marked && session.status !== "starting" && session.worktreeState !== state) {
                    await ctx.db.patch("acpSessions", session._id, { worktreeState: state });
                }
            }

            if (state === "removed") {
                const [newest] = sessions;

                // A chat that was given up says that its folder is gone, whichever way it went (`lib/retire.ts`).
                if (newest !== undefined) {
                    const place = { ...(branch !== undefined && { branch }), ...(commit !== undefined && { commit }) };

                    await onRetiredWorktreeRemoved(ctx, newest, place, ctx.now);
                }

                await forgetWorktreeGone(ctx, device._id as string, id);
            }
        }

        return { outcome: "recorded" as const };
    });

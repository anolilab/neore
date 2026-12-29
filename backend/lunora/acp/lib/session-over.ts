import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { claimFence, claimRow, recordClaimResult } from "../../lib/claim-once";
import { DELETED_AGENT_GRACE_MS } from "./constants";
import { isHostRunThread } from "./host-thread";
import { isLoadingSaved, touchSession } from "./sessions";

/**
 * Whether the agent of a session the computer still runs has anything left to run for. The computer asks about each idle session once a minute
 * (`HostPoster.checkSessions`): an idle session posts nothing, so nothing else would tell it that its chat was deleted, and its process would
 * run on and hold one of the computer's places. It asks, rather than being sent a command, because a command lapses while the computer sleeps.
 *
 * A chat deleted for good takes its session row with it. The delete leaves one record of the session (an `idempotencyClaims` row, scope
 * `host-session-gone`, key `<deviceId>:<hostSessionId>`, tagged with the owner), so "deleted" and "never known here" do not read the same: only
 * the first ends an agent.
 */
const SCOPE = "host-session-gone";

/** Long enough that a computer that slept for weeks with its agent still learns of it. */
const SESSION_GONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const keyOf = (deviceId: string, hostSessionId: string): string => `${deviceId}:${hostSessionId}`;

/** More sessions than this in one chat is not a real chat: the rest are not recorded. */
const SESSIONS_RECORDED = 50;

/**
 * Records each session of the chat as gone: the newest, and the ended ones an agent switch left behind, because a redelivered `session_open` of
 * any of them would otherwise make a new chat once its row is deleted with the chat (`isSessionRecordedGone`). Called with a permanent delete's
 * first page, while the rows still exist; a repeated call keeps the record.
 */
export const recordSessionGone = async (ctx: Pick<MutationCtx, "db">, thread: Pick<Doc<"threads">, "_id" | "runner" | "userId">): Promise<void> => {
    if (thread.userId === undefined || !isHostRunThread(thread)) {
        return;
    }

    const { page } = await ctx.db.acpSessions.findMany({ limit: SESSIONS_RECORDED, where: { threadId: thread._id } });

    for (const session of page) {
        if (session.userId !== thread.userId) {
            continue;
        }

        const key = keyOf(session.deviceId as string, session.hostSessionId);
        const claimedAt = await claimFence(ctx, SCOPE, key, { ttlMs: SESSION_GONE_TTL_MS, userId: session.userId });

        // The chat's id rides on the record, so a redelivered open is answered as it was while the row stood.
        if (claimedAt !== null) {
            await recordClaimResult(ctx, SCOPE, key, claimedAt, thread._id as string);
        }
    }
};

/** The deleted chat a session was recorded as gone with (`recordSessionGone`), when the device's owner is the one it belonged to; else `null`. */
export const chatOfGoneSession = async (
    ctx: Pick<MutationCtx, "db">,
    device: Pick<Doc<"devices">, "_id" | "userId">,
    hostSessionId: string,
): Promise<string | null> => {
    const gone = await claimRow(ctx, SCOPE, keyOf(device._id as string, hostSessionId));

    return gone !== null && gone.userId === device.userId ? (gone.result ?? "") : null;
};

/**
 * `true` when the agent may end, `false` when the chat can still use it, `undefined` for a session this device's owner has no record of.
 * A chat in the trash whose agent is told to end is marked (`agentStoppedAt`): restored later, its session stays ended (`restoreHostThread`).
 *
 * The computer also asks about a session whose agent is loading its saved one: the question is that session's sign of life, so it is not ended as one
 * that never opened (`calls.ts#endUnopenedSession`), and the answer is how the computer learns that the person stopped the load.
 */
export const isSessionOver = async (ctx: MutationCtx, device: Doc<"devices">, hostSessionId: string, now: number): Promise<boolean | undefined> => {
    const session = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } });

    if (!session) {
        const gone = await claimRow(ctx, SCOPE, keyOf(device._id as string, hostSessionId));

        return gone !== null && gone.userId === device.userId ? true : undefined;
    }

    if (session.userId !== device.userId) {
        return undefined;
    }

    const thread = await ctx.db.threads.findFirst({ where: { _id: session.threadId } });

    if (!thread || thread.deletingAt !== undefined) {
        return true;
    }

    if (thread.deleted !== true) {
        if (isLoadingSaved(session)) {
            await touchSession(ctx, session, undefined, now);
        }

        // Ended with its chat live: another session took the chat over, on this computer or another.
        return session.status === "ended";
    }

    if (now - (thread.deletedAt ?? now) < DELETED_AGENT_GRACE_MS) {
        return false;
    }

    if (session.agentStoppedAt === undefined) {
        await ctx.db.patch("acpSessions", session._id, { agentStoppedAt: now });
    }

    return true;
};

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { isDeviceInScope } from "../../devices/lib/scope";
import { patchById } from "../../lib/patch";
import { SESSION_TOUCH_MS } from "./constants";
import { revokeTokensOfSession } from "./gateway-token";
import { markerOfEndedSession } from "./move-marker";
import { closePreviewAfterCommit, endPreview } from "./preview";
import { offerOf } from "./start";
import { forkStartStillLive } from "./undecided-fork";

type Session = Doc<"acpSessions">;
type SessionStatus = Session["status"];

/**
 * The session a host thread runs in now: its newest. A thread has one when it is made (`session_open`), and a switch
 * to another host agent in the same thread (harness-switch.md, S3) ends it and opens the next, so a thread's
 * earlier sessions stay as `ended` rows and only the newest can be written into.
 */
export const sessionOfThread = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<Session | null> =>
    await ctx.db.acpSessions.findFirst({ orderBy: [{ _creationTime: "desc" }], where: { threadId } });

type ForkDevice = Pick<Doc<"devices">, "_id" | "acpOffers" | "encryptedSecret" | "userId">;

/**
 * Whether the computer a session ran on can still take its start: it exists, belongs to the session's owner, is still paired (its secret
 * is kept until it is revoked or removed) and still offers the (agent, folder) pair. The one check `reopenEndedSession` makes first, answered
 * `session_ended` when it fails, so what the web is told and what the send does read the same rule.
 */
export const reopenDeviceUsable = (session: Pick<Session, "agentKey" | "deviceId" | "folderId" | "userId">, device: ForkDevice | null | undefined): boolean =>
    device !== null &&
    device !== undefined &&
    device._id === session.deviceId &&
    device.userId === session.userId &&
    Boolean(device.encryptedSecret) &&
    offerOf(device, session.agentKey, session.folderId) !== undefined;

/** The session's computer, from the primary as a start reads it: the pairing decides the start, and a replica can show it as it was. */
export const reopenDeviceOf = async (ctx: Pick<QueryCtx, "db">, session: Pick<Session, "deviceId" | "userId">): Promise<Doc<"devices"> | null> =>
    await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId: session.userId } });

/**
 * An ended session whose chat can go on ({@link isReopenMarked}): a message sent to it opens a fresh session for the same agent, computer and folder in the
 * same chat (`session-reopen.ts`) - but only while its computer can still take the start. One condition for the send and for what the web is told about the
 * session and its computer (`reopenableSession` adds the project scope), so the composer accepts the message when the send would reopen.
 */
export const canReopenSession = (
    session: Pick<Session, "agentKey" | "awaitingForkResult" | "deviceId" | "folderId" | "openFailed" | "status" | "stoppedBy" | "userId"> | null | undefined,
    device: ForkDevice | null | undefined,
): boolean => session?.status === "ended" && isReopenMarked(session) && reopenDeviceUsable(session, device);

/**
 * Whether an ended session carries one of the three marks that let its chat go on. Without one it is ended for good: a person closed it, its computer was
 * removed, its chat was deleted or its approval was revoked.
 * - `awaitingForkResult`: a fork whose start failed, still waiting on the agent's report.
 * - `openFailed`: a start that was refused, failed or lapsed while the session was `starting` (`calls.ts#endStartingSession`, the desktop's close).
 * - `stoppedBy`: it had opened, and the app stopped or the agent did not answer a Stop. The new session loads the agent's saved one or takes the conversation
 *   over (`session-resume.ts`).
 */
export const isReopenMarked = (session: Pick<Session, "awaitingForkResult" | "openFailed" | "stoppedBy">): boolean =>
    session.awaitingForkResult === true || session.openFailed === true || session.stoppedBy !== undefined;

/**
 * Whether a session read now can be reopened, as {@link canReopenSession} says: the computer is looked up only for an ended session that carries a mark.
 * The send and the read both ask this. A computer limited to some projects also needs the thread's project to be one of them, as the send judges it
 * (`session-reopen.ts`): the thread is read only for such a computer, so every other chat pays nothing for it. What stays with the send alone is the
 * project's own access (`writableProject`: a project since deleted or no longer shared) and the team, which would cost a read of each on every view of the
 * chat: a composer that was offered a message may still be answered `session_ended` or `not_allowed`.
 */
export const reopenableSession = async (ctx: Pick<QueryCtx, "db">, session: Session | null | undefined): Promise<boolean> => {
    if (session?.status !== "ended" || !isReopenMarked(session)) {
        return false;
    }

    const device = await reopenDeviceOf(ctx, session);

    if (!canReopenSession(session, device)) {
        return false;
    }

    if (device?.projectIds === undefined) {
        return true;
    }

    const thread = await ctx.db.threads.findFirst({ where: { _id: session.threadId } });

    return thread !== null && isDeviceInScope(device, thread.projectId);
};

/** Whether a session waits for its agent to load the one it saved, which can take minutes. Its sends are refused meanwhile (`acp/send.ts`), so only its computer moves `lastEventAt`. */
export const isLoadingSaved = (session: Pick<Session, "nativeSessionId" | "status">): boolean =>
    session.status === "starting" && session.nativeSessionId !== undefined;

/**
 * Writes the session only when something it shows changed; `lastEventAt` moves at most every {@link SESSION_TOUCH_MS}.
 * A `starting` session is left `starting`: only its agent opening it (`session_open`) or the start failing leaves
 * that state, and a message held for it (acp-agent-host.md §4.6) must not skip either.
 */
export const touchSession = async (ctx: Pick<MutationCtx, "db">, session: Session, status: SessionStatus | undefined, now: number): Promise<void> => {
    const statusChanged = status !== undefined && status !== session.status && session.status !== "ended" && session.status !== "starting";
    const stale = session.lastEventAt === undefined || now - session.lastEventAt >= SESSION_TOUCH_MS;

    if (!statusChanged && !stale) {
        return;
    }

    await ctx.db.patch("acpSessions", session._id, { lastEventAt: now, updatedAt: now, ...(statusChanged && { status }) });
};

/**
 * Ends a session. A fork's session that ends no longer waits for its agent's report (it can never arrive), so it also leaves the source
 * chat's undecided forks (`forkSourceThreadId`), except while the computer's claimed start can still run (`forkStartStillLive`): the agent
 * may yet fork the source, so the mark stays until that start lapses. `awaitingForkResult` stays, which is what keeps a restored chat from
 * waiting on a start that lapsed (`restoreHostThread`). Every ending of a session goes through here except the open of a session whose chat was deleted
 * meanwhile (`ingest.ts#openSession`), which has already removed the mark in the same write that decided the fork.
 * The row is read again when it carries the mark, so a stale copy never writes old fields back.
 */
export const endSessionRow = async (ctx: Pick<MutationCtx, "db" | "scheduler">, session: Session, now: number): Promise<void> => {
    // The gateway tokens the session was given end with it, whichever path ended it, and so does a dev server it shares.
    await revokeTokensOfSession(ctx, session, now);
    await endPreview(ctx, session);

    // A fork whose `acp_start` the computer already claimed keeps its mark until that start lapses: the agent may still open and fork the
    // source's session, and releasing the source here (a delete) would let a turn into it that the fork then holds without its chat.
    // `hasUndecidedFork` lets go once the start lapses; a start nobody claimed is withdrawn and has nothing to wait for.
    // A move under way ends with its session (a revoked or removed computer, a deleted chat, a switch, a close): the chat is free again and says it was interrupted.
    const settled = markerOfEndedSession(session);

    if (session.forkSourceThreadId === undefined || (session.awaitingForkResult === true && (await forkStartStillLive(ctx, session, now)))) {
        await ctx.db.patch("acpSessions", session._id, { status: "ended", updatedAt: now, ...(settled !== undefined && { move: settled }) });

        return;
    }

    await patchById(ctx.db, "acpSessions", session._id, {
        forkSourceThreadId: undefined,
        status: "ended",
        updatedAt: now,
        ...(settled !== undefined && { move: settled }),
    });
};

/** Removes a session's row for good (its thread is gone, or its import was stale): its gateway tokens end with it, as with {@link endSessionRow}. */
export const deleteSessionRow = async (ctx: Pick<MutationCtx, "db" | "scheduler">, session: Session, now: number): Promise<void> => {
    await revokeTokensOfSession(ctx, session, now);
    await closePreviewAfterCommit(ctx, session.preview?.share, session.userId);
    await ctx.db.delete("acpSessions", session._id);
};

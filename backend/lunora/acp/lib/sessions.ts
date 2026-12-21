import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { patchById } from "../../lib/patch";
import { SESSION_TOUCH_MS } from "./constants";
import { revokeTokensOfSession } from "./gateway-token";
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
 * is kept until it is revoked or removed) and still offers the (agent, folder) pair. The one check `reopenFailedFork` makes first, answered
 * `session_ended` when it fails, so what the web is told and what the send does read the same rule.
 */
export const forkDeviceUsable = (session: Pick<Session, "agentKey" | "deviceId" | "folderId" | "userId">, device: ForkDevice | null | undefined): boolean =>
    device !== null &&
    device !== undefined &&
    device._id === session.deviceId &&
    device.userId === session.userId &&
    Boolean(device.encryptedSecret) &&
    offerOf(device, session.agentKey, session.folderId) !== undefined;

/** The session's computer, from the primary as a start reads it: the pairing decides the start, and a replica can show it as it was. */
export const forkDeviceOf = async (ctx: Pick<QueryCtx, "db">, session: Pick<Session, "deviceId" | "userId">): Promise<Doc<"devices"> | null> =>
    await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId: session.userId } });

/**
 * A fork whose start failed before its agent opened: the session ended still waiting on the agent's report, so a message sent to it
 * opens a fresh session in the same chat (`fork-reopen.ts`) - but only while its computer can still take the start. One condition for the
 * send and for what the web is told, so the composer accepts the message exactly when the send would reopen. A fork whose computer was
 * removed keeps `awaitingForkResult` and is ended for good.
 */
export const canResumeFork = (
    session: Pick<Session, "agentKey" | "awaitingForkResult" | "deviceId" | "folderId" | "status" | "userId"> | null | undefined,
    device: ForkDevice | null | undefined,
): boolean => session?.status === "ended" && session.awaitingForkResult === true && forkDeviceUsable(session, device);

/** Whether a session read now can be resumed, as {@link canResumeFork} says: the computer is looked up only for an ended session still awaiting its report. The send and the read both ask this. */
export const resumableFork = async (ctx: Pick<QueryCtx, "db">, session: Session | null | undefined): Promise<boolean> =>
    session?.status === "ended" && session.awaitingForkResult === true && canResumeFork(session, await forkDeviceOf(ctx, session));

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
export const endSessionRow = async (ctx: Pick<MutationCtx, "db">, session: Session, now: number): Promise<void> => {
    // The gateway tokens the session was given end with it, whichever path ended it.
    await revokeTokensOfSession(ctx, session, now);

    // A fork whose `acp_start` the computer already claimed keeps its mark until that start lapses: the agent may still open and fork the
    // source's session, and releasing the source here (a delete) would let a turn into it that the fork then holds without its chat.
    // `hasUndecidedFork` lets go once the start lapses; a start nobody claimed is withdrawn and has nothing to wait for.
    if (session.forkSourceThreadId === undefined || (session.awaitingForkResult === true && (await forkStartStillLive(ctx, session, now)))) {
        await ctx.db.patch("acpSessions", session._id, { status: "ended", updatedAt: now });

        return;
    }

    await patchById(ctx.db, "acpSessions", session._id, { forkSourceThreadId: undefined, status: "ended", updatedAt: now });
};

/** Removes a session's row for good (its thread is gone, or its import was stale): its gateway tokens end with it, as with {@link endSessionRow}. */
export const deleteSessionRow = async (ctx: Pick<MutationCtx, "db">, session: Session, now: number): Promise<void> => {
    await revokeTokensOfSession(ctx, session, now);
    await ctx.db.delete("acpSessions", session._id);
};

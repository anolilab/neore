import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { patchById } from "../../lib/patch";
import { SESSION_TOUCH_MS } from "./constants";

type Session = Doc<"acpSessions">;
type SessionStatus = Session["status"];

/**
 * The session a host thread runs in now: its newest. A thread has one when it is made (`session_open`), and a switch
 * to another host agent in the same thread (harness-switch.md, S3) ends it and opens the next, so a thread's
 * earlier sessions stay as `ended` rows and only the newest can be written into.
 */
export const sessionOfThread = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<Session | null> =>
    await ctx.db.acpSessions.findFirst({ orderBy: [{ _creationTime: "desc" }], where: { threadId } });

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
 * chat's undecided forks (`forkSourceThreadId`); `awaitingForkResult` stays, which is what keeps a restored chat from waiting on a start
 * that lapsed (`restoreHostThread`). Every ending of a session goes through here except the open of a session whose chat was deleted
 * meanwhile (`ingest.ts#openSession`), which has already removed the mark in the same write that decided the fork.
 * The row is read again when it carries the mark, so a stale copy never writes old fields back.
 */
export const endSessionRow = async (ctx: Pick<MutationCtx, "db">, session: Session, now: number): Promise<void> => {
    if (session.forkSourceThreadId === undefined) {
        await ctx.db.patch("acpSessions", session._id, { status: "ended", updatedAt: now });

        return;
    }

    await patchById(ctx.db, "acpSessions", session._id, { forkSourceThreadId: undefined, status: "ended", updatedAt: now });
};

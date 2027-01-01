import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { isLiveStream } from "../../chat/streaming/persistent/host";
import { taintOfSession } from "./session-taint";
import { sessionOfThread } from "./sessions";

/** What the agent is told when it asks for something only the person's own words may begin. */
export const NOT_OWN_WORDS = "A follow-up can be set only in a turn that the person's own message began. Ask them to ask for it themselves.";

/** The chat's newest turn on a computer, ended or not: a Stop ends it here before the computer has heard of it. */
export const newestHostTurn = async (ctx: Pick<QueryCtx, "db">, threadId: string): Promise<Doc<"persistentStreams"> | null> =>
    await ctx.db.persistentStreams.findFirst({ orderBy: [{ _creationTime: "desc" }], where: { producer: "host", threadId } });

/**
 * Whether the person's own words alone began this turn of theirs, as far as is stored here. Every doubt says no: the turn is over, somebody or something else
 * sent its prompt, an admin acting as the person did, the agent's session was forked or loaded with what nobody here knows it read (`restored`, whose requests only
 * the computer's window allows), or a taint of it is on record (`taintOfSession`). A quote in an earlier prompt leaves none: whether
 * work on that can still go on, the computer knows, and then vouches for no turn.
 */
export const isInOwnWords = (turn: Doc<"persistentStreams">, { session, userId }: { session: Doc<"acpSessions">; userId: string }): boolean =>
    turn.hostOwnWords === true &&
    turn.userId === userId &&
    isLiveStream(turn) &&
    turn.hostOrigin === undefined &&
    turn.hostImpersonated !== true &&
    session.restored !== true &&
    taintOfSession(session).length === 0;

/** The same of the turn a call was admitted in, for a write that decides by it: read again there, since a turn can end or another begin after the admission. */
export const runsOnOwnWords = async (
    ctx: Pick<QueryCtx, "db">,
    { threadId, turnId, userId }: { threadId: Id<"threads">; turnId: string; userId: string },
): Promise<boolean> => {
    const [session, turn] = await Promise.all([sessionOfThread(ctx, threadId), newestHostTurn(ctx, threadId)]);

    return session !== null && session.userId === userId && turn?.hostTurnId === turnId && isInOwnWords(turn, { session, userId });
};

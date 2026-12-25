/**
 * The form questions a host thread's live turn is waiting on, read once for the card's query and the answer's mutation, so the card shows
 * exactly what the answer will accept. The pause list names each waiting question and the slot of its request (`question-pause.ts`), so
 * only those chunks are read, by index: nothing is read while no question waits. The 20-question cap of a saved reply does not apply here.
 */
import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import type { HostQuestionField } from "./question-answers";
import { QUESTION_WAIT_MS } from "./question-limits";
import { parseQuestionPause } from "./question-pause";
import { liveHostStream } from "./waiting-requests";

/** Waiting questions read at most (an index read each): far past the 16 the computer keeps per session, and not the saved reply's cap. */
const LIVE_QUESTIONS_MAX = 64;

interface LiveQuestion {
    /** When the computer stops waiting, on the server's clock (`now`). */
    expiresAt: number;
    fields: HostQuestionField[];
    message: string;
    now: number;
    requestId: string;
}

export const liveQuestionsNow = async (ctx: Pick<QueryCtx, "db" | "now">, threadId: Id<"threads">): Promise<LiveQuestion[]> => {
    const stream = await liveHostStream(ctx, threadId);

    if (!stream) {
        return [];
    }

    const entries = (stream.hostPendingPermissions ?? []).flatMap((entry) => parseQuestionPause(entry) ?? []).slice(0, LIVE_QUESTIONS_MAX);
    const questions: LiveQuestion[] = [];

    for (const { requestId, seq } of entries) {
        const chunk = await ctx.db.persistentChunks.findFirst({ where: { seq, streamId: stream._id } });
        const { event } = chunk ?? {};

        if (chunk && event?.kind === "question_request" && event.requestId === requestId) {
            questions.push({
                expiresAt: chunk._creationTime + (event.waitLeftMs ?? QUESTION_WAIT_MS),
                fields: event.fields,
                message: event.message,
                now: ctx.now,
                requestId,
            });
        }
    }

    return questions;
};

/**
 * The form questions of one turn, from the events the computer posted (`question_request`, `question_resolved`, `question_refused`) to the record
 * the turn's reply keeps. The stream row remembers which chunks hold them (`hostQuestionSlots`), so the turn's end reads those by index: a long
 * reply, which is read only up to a cap, never costs a question its outcome. The live read (`lib/question-live.ts`) lists only the ones still waiting.
 */
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import type { HostAnswer, HostQuestionField } from "./question-answers";
import { composeAnswerRecord } from "./question-answers";
import { QUESTIONS_PER_REPLY_MAX, QUESTIONS_SAVED_MAX_CHARS } from "./question-limits";
import { parseQuestionPause } from "./question-pause";
import type { SavedHostQuestion } from "./question-read";

type Slots = Doc<"persistentStreams">["hostQuestionSlots"];

type AskEvent =
    | { fields: HostQuestionField[]; kind: "question_request"; message: string; requestId: string }
    | { kind: "question_refused"; labels?: string[]; message: string; reason: "secret" | "unsupported" };

/** One question of a turn: the event that asked it and how it ended, when the computer said. */
export interface TurnQuestion {
    ask: AskEvent;
    end?: { answers?: HostAnswer[]; outcome: "answered" | "cancelled" | "declined" | "expired" };
    seq: number;
}

/**
 * The slots after one event, posted at `seq`; the same array when the event changes none. `pending` is the pause list BEFORE the event: it names
 * the slot a resolution belongs to. A turn keeps the first `QUESTIONS_PER_REPLY_MAX` questions.
 */
export const questionSlotsAfter = (slots: Slots, pending: ReadonlyArray<string>, event: { kind: string; requestId?: string }, seq: number): Slots => {
    if (event.kind !== "question_request" && event.kind !== "question_refused" && event.kind !== "question_resolved") {
        return slots;
    }

    const open = pending.map((entry) => parseQuestionPause(entry)).find((entry) => entry !== undefined && entry.requestId === event.requestId);

    if (event.kind === "question_resolved") {
        return open === undefined ? slots : slots?.map((slot) => (slot.asked === open.seq ? { ...slot, ended: seq } : slot));
    }

    // A repeated request of one still open is the same question.
    return open !== undefined || (slots?.length ?? 0) >= QUESTIONS_PER_REPLY_MAX ? slots : [...(slots ?? []), { asked: seq }];
};

/** The turn's questions, oldest first: two reads by index for each, whatever the length of the turn. */
export const readTurnQuestions = async (
    ctx: Pick<QueryCtx, "db">,
    stream: Pick<Doc<"persistentStreams">, "_id" | "hostQuestionSlots">,
): Promise<TurnQuestion[]> => {
    const eventAt = async (seq: number) => {
        const chunk = await ctx.db.persistentChunks.findFirst({ where: { seq, streamId: stream._id } });

        return chunk?.event;
    };
    const slots = stream.hostQuestionSlots ?? [];
    const questions: TurnQuestion[] = [];

    for (const { asked, ended } of slots) {
        const ask = await eventAt(asked);

        if (ask?.kind !== "question_request" && ask?.kind !== "question_refused") {
            continue;
        }

        const end = ended === undefined ? undefined : await eventAt(ended);

        questions.push({ ask, seq: asked, ...(end?.kind === "question_resolved" && { end }) });
    }

    return questions;
};

/** A question without its answers: small, and still says what was asked and how it ended. */
const compactOf = ({ ask, end, seq }: TurnQuestion): SavedHostQuestion => {
    if (ask.kind === "question_refused") {
        return {
            message: ask.message,
            reason: ask.reason,
            requestId: `refused:${String(seq)}`,
            state: "refused",
            ...(ask.labels !== undefined && ask.labels.length > 0 && { labels: ask.labels }),
        };
    }

    // The computer closes what it left open before a turn's end, so one without an end was cut off (a Stop from here, a timeout): the computer may
    // have taken an answer that never reached us, and the record does not claim otherwise.
    return { message: ask.message, requestId: ask.requestId, state: end?.outcome ?? "unrecorded" };
};

const sizeOf = (question: SavedHostQuestion): number => JSON.stringify(question).length;

/**
 * What a turn's end keeps of its questions: each one's outcome, and its answers where they fit. The fields are left out (a saved question is never
 * answered again). The reply row is saved once at the end of a turn that cannot be allowed to fail on it, so the whole is capped: the
 * questions are kept without their answers first (the newest are left out if even those do not fit), then the answers are added, oldest first, while
 * there is room.
 */
export const savedQuestionsOf = (questions: ReadonlyArray<TurnQuestion>): SavedHostQuestion[] => {
    const saved: SavedHostQuestion[] = [];
    let size = 0;

    for (const question of questions) {
        const compact = compactOf(question);

        size += sizeOf(compact);

        if (size > QUESTIONS_SAVED_MAX_CHARS) {
            break;
        }

        saved.push(compact);
    }

    return saved.map((compact, index) => {
        const { ask, end } = questions[index] as TurnQuestion;

        if (ask.kind !== "question_request" || end?.outcome !== "answered" || end.answers === undefined) {
            return compact;
        }

        const full = { ...compact, answers: composeAnswerRecord(ask.fields, end.answers) };
        const grown = size + sizeOf(full) - sizeOf(compact);

        if (grown > QUESTIONS_SAVED_MAX_CHARS) {
            return compact;
        }

        size = grown;

        return full;
    });
};

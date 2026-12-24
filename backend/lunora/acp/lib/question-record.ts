/**
 * The form questions of one turn, folded from the events the computer posted (`question_request`, `question_resolved`, `question_refused`).
 * The reply the turn leaves (`lib/reply.ts`) folds them; the live read (`lib/question-live.ts`) lists only the ones still waiting and needs no fold. Pure; never throws, whatever the chunks hold.
 */
import type { HostAnswer, HostQuestionField } from "./question-answers";
import { composeAnswerRecord } from "./question-answers";
import { QUESTIONS_PER_REPLY_MAX, QUESTIONS_SAVED_MAX_CHARS } from "./question-limits";
import type { SavedHostQuestion } from "./question-read";

type QuestionOutcome = "answered" | "cancelled" | "declined" | "expired";

/** What `foldQuestionEvent` reads of an event; the stored chunk event and the posted one both fit. */
type QuestionEvent =
    | { fields: HostQuestionField[]; kind: "question_request"; message: string; requestId: string }
    | { answers?: HostAnswer[]; kind: "question_resolved"; outcome: QuestionOutcome; requestId: string }
    | { kind: "question_refused"; labels?: string[]; message: string; reason: "secret" | "unsupported" };

interface QuestionItem {
    answers?: HostAnswer[];
    fields?: HostQuestionField[];
    labels?: string[];
    message: string;
    outcome?: QuestionOutcome;
    reason?: "secret" | "unsupported";
    refused: boolean;
    requestId: string;
}

export interface QuestionLedger {
    byId: Map<string, QuestionItem>;
    items: QuestionItem[];
}

export const emptyQuestionLedger = (): QuestionLedger => {
    return { byId: new Map(), items: [] };
};

export const isQuestionEvent = (event: { kind: string } | null | undefined): event is QuestionEvent =>
    event?.kind === "question_request" || event?.kind === "question_resolved" || event?.kind === "question_refused";

/** Folds one event, posted at `seq`, in. Events must come oldest first. A turn keeps at most `QUESTIONS_PER_REPLY_MAX`: later ones are not kept. */
export const foldQuestionEvent = (ledger: QuestionLedger, event: QuestionEvent, seq: number): void => {
    if (event.kind === "question_resolved") {
        const item = ledger.byId.get(event.requestId);

        if (item && item.outcome === undefined) {
            item.outcome = event.outcome;

            if (event.outcome === "answered" && event.answers !== undefined) {
                item.answers = event.answers;
            }
        }

        return;
    }

    if (ledger.items.length >= QUESTIONS_PER_REPLY_MAX) {
        return;
    }

    if (event.kind === "question_refused") {
        ledger.items.push({
            message: event.message,
            reason: event.reason,
            refused: true,
            requestId: `refused:${String(seq)}`,
            ...(event.labels !== undefined && event.labels.length > 0 && { labels: event.labels }),
        });

        return;
    }

    // A repeated request of one still open is the same question.
    const known = ledger.byId.get(event.requestId);

    if (known && known.outcome === undefined) {
        return;
    }

    const item: QuestionItem = { fields: event.fields, message: event.message, refused: false, requestId: event.requestId };

    ledger.items.push(item);
    ledger.byId.set(event.requestId, item);
};

const savedQuestionOf = (item: QuestionItem): SavedHostQuestion => {
    const state = item.refused ? "refused" : (item.outcome ?? "cancelled");

    return {
        message: item.message,
        requestId: item.requestId,
        state,
        ...(item.labels !== undefined && { labels: item.labels }),
        ...(item.reason !== undefined && { reason: item.reason }),
        ...(state === "answered" && item.fields !== undefined && item.answers !== undefined && { answers: composeAnswerRecord(item.fields, item.answers) }),
    };
};

/**
 * What a turn's end keeps of its questions: each one's outcome, a question still open reading `cancelled`. The fields are left out (a
 * saved question is never answered again), so the record stays small.
 */
export const savedQuestionsOf = (ledger: QuestionLedger): SavedHostQuestion[] => {
    const saved: SavedHostQuestion[] = [];
    let size = 0;

    for (const item of ledger.items) {
        const question = savedQuestionOf(item);

        size += JSON.stringify(question).length;

        // The reply row is saved once at the end of a turn that cannot be allowed to fail on it: what does not fit is not kept.
        if (size > QUESTIONS_SAVED_MAX_CHARS) {
            break;
        }

        saved.push(question);
    }

    return saved;
};

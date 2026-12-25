/**
 * The bounds of a coding agent's form question (`question_request`, `acp_answer`). The desktop's core holds the same numbers
 * (`packages/device-core/src/acp_question.rs`). No framework imports: the web
 * reads this file too (`@neore/backend/acp/question-limits`).
 */

/** Fields in one form. */
export const QUESTION_MAX_FIELDS = 10;
/** Choices of one choice field. */
export const QUESTION_MAX_CHOICES = 50;
/** A field's label and each choice's label, in UTF-16 units (`.length`), as every cap here. */
export const QUESTION_LABEL_MAX = 200;
export const QUESTION_DESCRIPTION_MAX = 500;
/** The agent's message above the form. */
export const QUESTION_MESSAGE_MAX = 2000;
/** One text answer, in UTF-16 units. An agent's own `minLength` and `maxLength` count code points. */
export const QUESTION_TEXT_ANSWER_MAX = 4000;
/** The id the agent gave the request, as everywhere else. */
export const QUESTION_REQUEST_ID_MAX = 128;
/** How long the computer lets a question wait before it tells the agent the question expired (`WAIT` in the core). */
export const QUESTION_WAIT_MS = 30 * 60_000;
/** The labels a refused form names. */
export const QUESTION_REFUSED_LABELS_MAX = 10;
/** Questions a reply keeps for one turn: the newest ones past it are dropped, the turn is saved all the same. */
export const QUESTIONS_PER_REPLY_MAX = 20;
/** The most UTF-16 units of questions a reply keeps in all (as JSON). */
export const QUESTIONS_SAVED_MAX_CHARS = 60_000;

const SOON_MS = 5 * 60_000;
const LAST_MINUTE_MS = 60_000;

/**
 * What a card shows of the time left to answer: `time` as minutes and seconds, and the `step` it is in. A screen reader is told the step, not every
 * second. Only the computer ends a question, so `over` says that the time is up, not that the question is gone.
 */
export const waitOf = (leftMs: number): { step: "last_minute" | "over" | "plenty" | "soon"; time: string } => {
    const seconds = Math.max(0, Math.ceil(leftMs / 1000));
    const time = `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, "0")}`;

    if (seconds === 0) {
        return { step: "over", time };
    }

    if (leftMs > SOON_MS) {
        return { step: "plenty", time };
    }

    return { step: leftMs > LAST_MINUTE_MS ? "soon" : "last_minute", time };
};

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
/** The labels a refused form names. */
export const QUESTION_REFUSED_LABELS_MAX = 10;
/** Questions a reply keeps for one turn: the newest ones past it are dropped, the turn is saved all the same. */
export const QUESTIONS_PER_REPLY_MAX = 20;
/** The most UTF-16 units of questions a reply keeps in all (as JSON). */
export const QUESTIONS_SAVED_MAX_CHARS = 60_000;

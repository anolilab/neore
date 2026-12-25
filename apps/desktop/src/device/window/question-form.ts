/**
 * What the local window does with a form question, as plain data, so the words and the checks are tested without a page: the first draft of
 * each field, the checks an answer gets before it is sent, and the messages (English, like the rest of that window).
 *
 * These checks only save a round trip: the core checks every answer again against the question that is waiting, and its word is the last
 * (`acp_question.rs`). The light format checks are the same table on both sides (`tests/common/question_formats.json`).
 */
import type { HostAnswer, HostQuestionField, QuestionFormat } from "../../acp/question";
import { fitsFormat, QUESTION_LIMITS } from "../../acp/question";

/** What a field holds while it is being filled in: text of the box, "yes"/"no"/"" for a boolean, the ticked choice indexes. */
export type Draft = number[] | string;

export const SEND_LABEL = "Send answer";
export const DECLINE_LABEL = "Decline";

/** From here on the time left is a warning. */
const SOON_MS = 5 * 60_000;
const LAST_MINUTE_MS = 60_000;

/**
 * What a card says about the time left: `shown` for the eye, every second, and `spoken`, which changes only when a step is crossed, so a screen
 * reader is not read the clock. At zero the core ends the question and its card goes; until then the words stay true.
 */
export const waitText = (leftMs: number): { isSoon: boolean; shown: string; spoken: string } => {
    if (leftMs <= 0) {
        return { isSoon: true, shown: "The time to answer is up.", spoken: "The time to answer is up." };
    }

    const seconds = Math.ceil(leftMs / 1000);
    const time = `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, "0")}`;

    if (leftMs > SOON_MS) {
        return { isSoon: false, shown: `Expires in ${time}`, spoken: "More than 5 minutes left to answer." };
    }

    return {
        isSoon: true,
        shown: `Answer soon: expires in ${time}`,
        spoken: leftMs <= LAST_MINUTE_MS ? "Less than a minute left to answer." : "Less than 5 minutes left to answer.",
    };
};

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu;
const characters = (text: string): number => [...text].length;

const FORMAT_HINT: Record<QuestionFormat, string> = {
    date: "Enter a date as YYYY-MM-DD.",
    "date-time": "Enter a date and time like 2024-05-06T07:08:09Z.",
    email: "Enter an email address.",
    uri: "Enter an address like https://example.com.",
};

const yesNo = (value: boolean): string => (value ? "yes" : "no");

/** The first draft of a field: the agent's default when it had one that fits, else empty. */
export const initialDraft = (field: HostQuestionField): Draft => {
    const { default: standing } = field;

    switch (field.kind) {
        case "boolean": {
            return typeof standing === "boolean" ? yesNo(standing) : "";
        }
        case "choice":
        case "multi_choice": {
            return Array.isArray(standing) ? [...standing] : [];
        }
        case "integer":
        case "number": {
            return typeof standing === "number" ? String(standing) : "";
        }
        default: {
            return typeof standing === "string" ? standing : "";
        }
    }
};

export const initialDrafts = (fields: HostQuestionField[]): Map<string, Draft> => new Map(fields.map((field) => [field.id, initialDraft(field)]));

const noun = (count: number, one: string, many: string): string => `${String(count)} ${count === 1 ? one : many}`;

interface Read {
    answer?: HostAnswer["value"];
    error?: string;
}

const readText = (field: HostQuestionField, draft: string): Read => {
    const count = characters(draft);

    if (draft === "") {
        return field.required ? { error: "Required." } : {};
    }

    // The core counts the cap in UTF-16 units, as the backend does; an agent's own bounds are in characters.
    if (draft.length > QUESTION_LIMITS.textAnswer) {
        return { error: `At most ${noun(QUESTION_LIMITS.textAnswer, "character", "characters")}.` };
    }

    if (field.min !== undefined && count < field.min) {
        return { error: `At least ${noun(field.min, "character", "characters")}.` };
    }

    if (field.max !== undefined && count > field.max) {
        return { error: `At most ${noun(field.max, "character", "characters")}.` };
    }

    if (field.format !== undefined && !fitsFormat(field.format, draft)) {
        return { error: FORMAT_HINT[field.format] };
    }

    return { answer: draft };
};

const readNumber = (field: HostQuestionField, draft: string): Read => {
    const text = draft.trim();

    if (text === "") {
        return field.required ? { error: "Required." } : {};
    }

    const value = NUMBER.test(text) ? Number(text) : NaN;

    if (!Number.isFinite(value)) {
        return { error: "Enter a number." };
    }

    if (field.kind === "integer" && !Number.isSafeInteger(value)) {
        return { error: "Enter a whole number." };
    }

    if (field.min !== undefined && value < field.min) {
        return { error: `At least ${String(field.min)}.` };
    }

    if (field.max !== undefined && value > field.max) {
        return { error: `At most ${String(field.max)}.` };
    }

    return { answer: value };
};

const readPicks = (field: HostQuestionField, draft: number[]): Read => {
    const unique = [...new Set(draft)];

    if (field.kind === "choice") {
        if (unique.length === 1) {
            return { answer: unique };
        }

        return field.required ? { error: "Pick one." } : {};
    }

    if (unique.length === 0) {
        return field.required ? { error: `Pick at least ${noun(Math.max(field.min ?? 1, 1), "choice", "choices")}.` } : {};
    }

    if (field.min !== undefined && unique.length < field.min) {
        return { error: `Pick at least ${noun(field.min, "choice", "choices")}.` };
    }

    if (field.max !== undefined && unique.length > field.max) {
        return { error: `Pick at most ${noun(field.max, "choice", "choices")}.` };
    }

    return { answer: unique };
};

/** One field's draft as an answer (left out when optional and empty) or as the message to show next to it. */
export const readField = (field: HostQuestionField, draft: Draft | undefined): Read => {
    switch (field.kind) {
        case "boolean": {
            if (draft === "yes" || draft === "no") {
                return { answer: draft === "yes" };
            }

            return field.required ? { error: "Choose Yes or No." } : {};
        }
        case "choice":
        case "multi_choice": {
            return readPicks(field, Array.isArray(draft) ? draft : []);
        }
        case "integer":
        case "number": {
            return readNumber(field, typeof draft === "string" ? draft : "");
        }
        default: {
            return readText(field, typeof draft === "string" ? draft : "");
        }
    }
};

/** Every field read: the answers to send (in the form's order), or the message for each field that does not fit. */
export const readForm = (fields: HostQuestionField[], drafts: ReadonlyMap<string, Draft>): { answers: HostAnswer[]; errors: Map<string, string> } => {
    const answers: HostAnswer[] = [];
    const errors = new Map<string, string>();

    for (const field of fields) {
        const read = readField(field, drafts.get(field.id));

        if (read.error !== undefined) {
            errors.set(field.id, read.error);
        } else if (read.answer !== undefined) {
            answers.push({ id: field.id, value: read.answer });
        }
    }

    return { answers, errors };
};

const textHint = (min: number | undefined, max: number | undefined): string | undefined => {
    if (min !== undefined && max !== undefined) {
        return `${String(min)} to ${String(max)} characters`;
    }

    if (min !== undefined) {
        return `At least ${noun(min, "character", "characters")}`;
    }

    return max === undefined ? undefined : `Up to ${noun(max, "character", "characters")}`;
};

const numberHint = (min: number | undefined, max: number | undefined): string | undefined => {
    if (min !== undefined && max !== undefined) {
        return `${String(min)} to ${String(max)}`;
    }

    if (min !== undefined) {
        return `At least ${String(min)}`;
    }

    return max === undefined ? undefined : `At most ${String(max)}`;
};

const picksHint = (min: number | undefined, max: number | undefined): string | undefined => {
    if (min !== undefined && max !== undefined) {
        return `Pick ${String(min)} to ${String(max)}`;
    }

    if (min !== undefined) {
        return `Pick at least ${String(min)}`;
    }

    return max === undefined ? undefined : `Pick up to ${String(max)}`;
};

/** What a field says about its bounds, for the hint under its label. */
export const boundsHint = (field: HostQuestionField): string | undefined => {
    const { max, min } = field;

    switch (field.kind) {
        case "integer":
        case "number": {
            return numberHint(min, max);
        }
        case "multi_choice": {
            return picksHint(min, max);
        }
        case "text": {
            return textHint(min, max);
        }
        default: {
            return undefined;
        }
    }
};

/** Changes whenever the set of waiting questions does: the window redraws only then, so what is typed is never cut off. */
export const questionsSignature = (questions: ReadonlyArray<{ id: number }>): string => questions.map((question) => String(question.id)).join(",");

const lengthWords = (min: number | undefined, max: number | undefined): string => {
    if (min !== undefined && max !== undefined) {
        return `Use ${String(min)} to ${String(max)} characters.`;
    }

    if (min !== undefined) {
        return `Use at least ${noun(min, "character", "characters")}.`;
    }

    return max === undefined ? "That is the wrong length." : `Use at most ${noun(max, "character", "characters")}.`;
};

const rangeWords = (min: number | undefined, max: number | undefined): string => {
    if (min !== undefined && max !== undefined) {
        return `Enter a number from ${String(min)} to ${String(max)}.`;
    }

    if (min !== undefined) {
        return `Enter a number of at least ${String(min)}.`;
    }

    return max === undefined ? "That number is out of range." : `Enter a number of at most ${String(max)}.`;
};

/** What the core's fixed reasons say, in plain words for the field they name (`acp_question.rs#check_value`). */
const CORE_REASONS: Record<string, (field: HostQuestionField) => string> = {
    "a choice twice": () => "Pick each choice once.",
    "answered twice": () => "This field was answered twice.",
    "not a choice": () => "Pick one of the choices.",
    "not a number": () => "Enter a number.",
    "not a whole number": () => "Enter a whole number.",
    "out of range": (field) => rangeWords(field.min, field.max),
    "pick exactly one": () => "Pick one.",
    required: () => "Required.",
    "too long": () => `At most ${noun(QUESTION_LIMITS.textAnswer, "character", "characters")}.`,
    "wrong format": (field) => (field.format === undefined ? "That does not look right." : FORMAT_HINT[field.format]),
    "wrong kind of value": () => "That is not an answer to this field.",
    "wrong length": (field) => lengthWords(field.min, field.max),
    "wrong number of picks": (field) => `${picksHint(field.min, field.max) ?? "Pick a different number of choices"}.`,
};

const CORE_FAILURE = /^(f\d{1,2}): (.+)$/u;

/**
 * An answer the core refused (`f0: wrong length`), as the field it names and a message in plain words to show beside it. `undefined` for any other
 * failure (a question answered elsewhere, a refused call), which the card words itself. The core's phrase is a fixed token and never holds a value.
 */
export const coreFailure = (message: string, fields: ReadonlyArray<HostQuestionField>): { id: string; message: string } | undefined => {
    const [, id, reason] = CORE_FAILURE.exec(message.trim()) ?? [];
    const field = fields.find((candidate) => candidate.id === id);
    const words = reason === undefined ? undefined : CORE_REASONS[reason];

    return field === undefined || words === undefined ? undefined : { id: field.id, message: words(field) };
};

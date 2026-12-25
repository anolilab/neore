/**
 * A coding agent's form question, its answers and the record the thread keeps (`question_request`, `acp_answer`,
 * `providerMetadata.neore.hostQuestions`). Pure and free of framework imports: the backend judges an answer with it before it signs a call,
 * and the web uses the same judgement for the card's inline errors (`@neore/backend/acp/question-answers`). The computer's core judges
 * the same rules again (`packages/device-core/src/acp_question.rs`); a problem names a field id and a fixed code, never the value.
 */
import { QUESTION_MAX_CHOICES, QUESTION_MAX_FIELDS, QUESTION_TEXT_ANSWER_MAX } from "./question-limits";

type HostQuestionKind = "boolean" | "choice" | "integer" | "multi_choice" | "number" | "text";
type HostQuestionFormat = "date" | "date-time" | "email" | "uri";
/** A choice answer is the INDEXES of the picked labels: exactly one for `choice`, distinct ones for `multi_choice`. */
export type HostAnswerValue = boolean | number | number[] | string;

export interface HostQuestionField {
    choices?: string[];
    default?: HostAnswerValue;
    description?: string;
    format?: HostQuestionFormat;
    id: string;
    kind: HostQuestionKind;
    label: string;
    max?: number;
    min?: number;
    required: boolean;
}

export interface HostAnswer {
    id: string;
    value: HostAnswerValue;
}

const FIELD_ID = /^f\d{1,2}$/u;

const isChoiceKind = (kind: HostQuestionKind): boolean => ["choice", "multi_choice"].includes(kind);
const isRangedKind = (kind: HostQuestionKind): boolean => ["integer", "multi_choice", "number", "text"].includes(kind);

/** Code points, as JSON Schema counts an agent's own `minLength` and `maxLength` (a text field's `min` and `max`). Every other cap here is in `.length` units. */
const lengthOf = (text: string): number => [...text].length;

/**
 * Whether a form's fields are well made: 1 to 10, ids of the shape the desktop makes and distinct, labels for choices only on choice kinds
 * (1 to 50, never two equal), a range only where the kind has one, a format only on text. The ingest refuses a form that is not.
 */
export const fieldsAreWellFormed = (fields: ReadonlyArray<HostQuestionField>): boolean => {
    if (fields.length === 0 || fields.length > QUESTION_MAX_FIELDS || new Set(fields.map((field) => field.id)).size !== fields.length) {
        return false;
    }

    return fields.every((field) => {
        if (!FIELD_ID.test(field.id)) {
            return false;
        }

        if (isChoiceKind(field.kind)) {
            const { choices } = field;

            if (choices === undefined || choices.length === 0 || choices.length > QUESTION_MAX_CHOICES || new Set(choices).size !== choices.length) {
                return false;
            }
        } else if (field.choices !== undefined) {
            return false;
        }

        if (!isRangedKind(field.kind) && (field.min !== undefined || field.max !== undefined)) {
            return false;
        }

        if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
            return false;
        }

        return field.format === undefined || field.kind === "text";
    });
};

export type AnswerProblemCode =
    | "choice_twice"
    | "not_a_choice"
    | "not_a_number"
    | "not_a_whole_number"
    | "out_of_range"
    | "pick_one"
    | "required"
    | "too_long"
    | "twice"
    | "unknown_field"
    | "wrong_format"
    | "wrong_kind"
    | "wrong_length"
    | "wrong_picks";

interface AnswerProblem {
    code: AnswerProblemCode;
    /** The field the problem is about; absent only for a problem of the answer as a whole. */
    id?: string;
}

/**
 * The formats are the computer's own rules (`packages/device-core/src/acp_question.rs`: `email_ok`, `uri_ok`, `date_ok`, `date_time_ok`), written
 * the same way here so a card, the backend and the computer say yes and no together.
 */

/** Rust's `char::is_whitespace`: Unicode White_Space (not JavaScript's `\s`, which has U+FEFF and lacks U+0085). */
const WHITESPACE = /[\t\n\v\f\r \u{85}\u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}]/u;
const ASCII_DIGITS = /^\d+$/u;
const UTC_DESIGNATOR = /Z$/iu;
const TIME_SEPARATOR = /T/iu;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/u;

/** `a@b.c`: one `@`, something on both sides, a dot inside the domain, no whitespace. A light check; the agent judges the rest. */
const isEmail = (text: string): boolean => {
    const at = text.indexOf("@");

    if (at === -1 || WHITESPACE.test(text)) {
        return false;
    }

    const local = text.slice(0, at);
    const domain = text.slice(at + 1);
    const dot = domain.indexOf(".");

    return local !== "" && !domain.includes("@") && dot > 0 && dot < domain.length - 1 && !domain.endsWith(".");
};

/** Rust's `char::is_control`: the C0 and C1 control characters. */
const hasControl = (text: string): boolean =>
    [...text].some((character) => {
        const code = character.codePointAt(0) ?? 0;

        return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    });

/** A scheme, a colon and something after it, no whitespace or control character. */
const isUri = (text: string): boolean => {
    const colon = text.indexOf(":");

    return colon > 0 && SCHEME.test(text.slice(0, colon)) && colon < text.length - 1 && !WHITESPACE.test(text) && !hasControl(text);
};

/** Exactly `length` ASCII digits as a number, or undefined. */
const digits = (text: string, length: number): number | undefined => (text.length === length && ASCII_DIGITS.test(text) ? Number(text) : undefined);

/** A calendar date in `YYYY-MM-DD` form that exists. */
export const isDate = (text: string): boolean => {
    const parts = text.split("-");

    if (parts.length !== 3) {
        return false;
    }

    const [year, month, day] = [digits(parts[0] ?? "", 4), digits(parts[1] ?? "", 2), digits(parts[2] ?? "", 2)];

    if (year === undefined || month === undefined || day === undefined || month < 1 || month > 12) {
        return false;
    }

    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;

    return day >= 1 && day <= days;
};

const clockPart = (text: string, max: number): boolean => {
    const value = digits(text, 2);

    return value !== undefined && value <= max;
};

/** `date` `T` `HH:MM[:SS[.fraction]]` and `Z` or `+HH:MM`: the zone is required, as the agent's schema says (RFC 3339). */
export const isDateTime = (text: string): boolean => {
    const split = text.search(TIME_SEPARATOR);

    if (split < 0 || !isDate(text.slice(0, split))) {
        return false;
    }

    const time = text.slice(split + 1);
    let clock: string;

    if (UTC_DESIGNATOR.test(time)) {
        clock = time.slice(0, -1);
    } else {
        const at = Math.max(time.lastIndexOf("+"), time.lastIndexOf("-"));

        if (at < 0) {
            return false;
        }

        const offset = time.slice(at + 1).split(":");

        if (offset.length !== 2 || !clockPart(offset[0] ?? "", 23) || !clockPart(offset[1] ?? "", 59)) {
            return false;
        }

        clock = time.slice(0, at);
    }

    const dot = clock.indexOf(".");
    const whole = dot === -1 ? clock : clock.slice(0, dot);
    const fraction = dot === -1 ? undefined : clock.slice(dot + 1);

    if (fraction !== undefined && !ASCII_DIGITS.test(fraction)) {
        return false;
    }

    const parts = whole.split(":");

    return (
        (parts.length === 2 || parts.length === 3) &&
        clockPart(parts[0] ?? "", 23) &&
        clockPart(parts[1] ?? "", 59) &&
        (parts[2] === undefined || clockPart(parts[2], 60)) &&
        (fraction === undefined || parts.length === 3)
    );
};

const textProblem = (field: HostQuestionField, text: string): AnswerProblemCode | undefined => {
    // The cap is in `.length` units (what the schema validators count); the agent's own bounds are in code points.
    if (text.length > QUESTION_TEXT_ANSWER_MAX) {
        return "too_long";
    }

    // An optional field may be left empty, whatever its shortest answer or its format.
    if (text === "") {
        return field.required ? "required" : undefined;
    }

    const count = lengthOf(text);

    if ((field.min !== undefined && count < field.min) || (field.max !== undefined && count > field.max)) {
        return "wrong_length";
    }

    if (field.format === undefined) {
        return undefined;
    }

    const fits = { date: isDate, "date-time": isDateTime, email: isEmail, uri: isUri }[field.format](text);

    return fits ? undefined : "wrong_format";
};

const picksProblem = (field: HostQuestionField, picks: number[]): AnswerProblemCode | undefined => {
    const known = field.choices?.length ?? 0;

    if (picks.some((pick) => !Number.isSafeInteger(pick) || pick < 0 || pick >= known)) {
        return "not_a_choice";
    }

    if (new Set(picks).size !== picks.length) {
        return "choice_twice";
    }

    if (field.kind === "choice") {
        return picks.length === 1 ? undefined : "pick_one";
    }

    const floor = Math.max(field.min ?? 0, field.required ? 1 : 0);

    return picks.length < floor || (field.max !== undefined && picks.length > field.max) ? "wrong_picks" : undefined;
};

/** What is wrong with one value for one field, or undefined. */
export const valueProblem = (field: HostQuestionField, value: unknown): AnswerProblemCode | undefined => {
    switch (field.kind) {
        case "boolean": {
            return typeof value === "boolean" ? undefined : "wrong_kind";
        }
        case "integer":
        case "number": {
            if (typeof value !== "number") {
                return "wrong_kind";
            }

            if (!Number.isFinite(value)) {
                return "not_a_number";
            }

            if (field.kind === "integer" && !Number.isSafeInteger(value)) {
                return "not_a_whole_number";
            }

            return (field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max) ? "out_of_range" : undefined;
        }
        case "text": {
            return typeof value === "string" ? textProblem(field, value) : "wrong_kind";
        }
        default: {
            return Array.isArray(value) && value.every((pick) => typeof pick === "number") ? picksProblem(field, value as number[]) : "wrong_kind";
        }
    }
};

/**
 * Every rule of an answer against the question's own fields: known and distinct ids, the kind and bounds of each value, every required
 * field present. The answers go out as given (an optional text field answered with nothing is left out, as if not answered).
 */
export const validateAnswers = (
    fields: ReadonlyArray<HostQuestionField>,
    answers: ReadonlyArray<HostAnswer>,
): { answers: HostAnswer[]; ok: true } | { ok: false; problem: AnswerProblem } => {
    if (answers.length > fields.length) {
        return { ok: false, problem: { code: "twice" } };
    }

    const kept: HostAnswer[] = [];
    const seen = new Set<string>();

    for (const answer of answers) {
        const field = fields.find((candidate) => candidate.id === answer.id);

        if (!field) {
            return { ok: false, problem: { code: "unknown_field" } };
        }

        if (seen.has(field.id)) {
            return { ok: false, problem: { code: "twice", id: field.id } };
        }

        seen.add(field.id);

        const code = valueProblem(field, answer.value);

        if (code !== undefined) {
            return { ok: false, problem: { code, id: field.id } };
        }

        if (field.kind === "text" && answer.value === "" && !field.required) {
            continue;
        }

        kept.push({ id: field.id, value: answer.value });
    }

    const missing = fields.find((field) => field.required && !seen.has(field.id));

    return missing ? { ok: false, problem: { code: "required", id: missing.id } } : { answers: kept, ok: true };
};

/** One answered field as the thread keeps it: the ask-user card's shape (`question`, `selected`, `note`), and a yes or no or a number beside it as a value. */
export interface HostQuestionEntry {
    /** Set when `note` is a date or a time, so the client can write it as the reader does (`writtenNote`). */
    format?: "date" | "date-time";
    note?: string;
    question: string;
    selected: string[];
    /** A yes or no, or a number: the client words it in the reader's language ("Yes", "1,5"), so no English is stored. */
    value?: boolean | number;
}

/** The record of an answer, in the form's order. Never throws: an answer that does not fit its field is left out. */
export const composeAnswerRecord = (fields: ReadonlyArray<HostQuestionField>, answers: ReadonlyArray<HostAnswer>): HostQuestionEntry[] => {
    const entries: HostQuestionEntry[] = [];

    for (const field of fields) {
        const answer = answers.find((candidate) => candidate.id === field.id);

        if (!answer || valueProblem(field, answer.value) !== undefined) {
            continue;
        }

        const { value } = answer;

        if (typeof value === "boolean" || typeof value === "number") {
            entries.push({ question: field.label, selected: [], value });
        } else if (Array.isArray(value)) {
            entries.push({ question: field.label, selected: value.flatMap((pick) => field.choices?.[pick] ?? []) });
        } else {
            const format = field.format === "date" || field.format === "date-time" ? field.format : undefined;

            entries.push({ note: value, question: field.label, selected: [], ...(format !== undefined && { format }) });
        }
    }

    return entries;
};

/** An answer's text as the reader writes it: a date or a time in their language and zone, anything else as it was typed. */
export const writtenNote = ({ format, note }: Pick<HostQuestionEntry, "format" | "note">, locale: string | undefined): string | undefined => {
    if (note === undefined || format === undefined) {
        return note;
    }

    // A date has no zone: read as local midnight, it stays the day that was picked.
    const at = new Date(format === "date" ? `${note}T00:00:00` : note);

    return Number.isNaN(at.getTime())
        ? note
        : new Intl.DateTimeFormat(locale, { dateStyle: "medium", ...(format === "date-time" && { timeStyle: "short" }) }).format(at);
};

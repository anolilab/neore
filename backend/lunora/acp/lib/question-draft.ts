/**
 * What a person has typed into a coding agent's form question, and how it becomes the answer the backend takes. The rules are the backend's own
 * (`./question-answers`), so an inline error is the refusal the server would give. Pure, no framework imports: the web card and the phone's card
 * both use it (`@neore/backend/acp/question-draft`).
 */
import type { AnswerProblemCode, HostAnswer, HostAnswerValue, HostQuestionField } from "./question-answers";
import { isDate, valueProblem } from "./question-answers";

/** One field's draft. Text, numbers and a date are kept as typed; a yes or no as picked (`undefined` = not answered); picks as choice indexes. */
export interface FieldDraft {
    bool?: boolean;
    picks: number[];
    text: string;
}

export type QuestionDraft = Record<string, FieldDraft>;

const pad = (value: number): string => String(value).padStart(2, "0");

/**
 * A `date-time` answer as the browser's local input shows it (`YYYY-MM-DDTHH:mm`, with `:ss` and `.SSS` only when the time has them, so an
 * untouched default keeps its seconds); a value that is not a time gives an empty box.
 */
export const toLocalDateTime = (value: string): string => {
    const at = new Date(value);

    if (Number.isNaN(at.getTime())) {
        return "";
    }

    const [seconds, milliseconds] = [at.getSeconds(), at.getMilliseconds()];
    const clock = `${pad(at.getHours())}:${pad(at.getMinutes())}${seconds > 0 || milliseconds > 0 ? `:${pad(seconds)}` : ""}${milliseconds > 0 ? `.${String(milliseconds).padStart(3, "0")}` : ""}`;

    return `${String(at.getFullYear()).padStart(4, "0")}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${clock}`;
};

/** The decimal separator of a locale (`,` in German), `.` when the runtime does not know the locale. Read off a formatted number: the phone's engine may lack `formatToParts`. */
const decimalSeparatorOf = (locale: string | undefined): string => {
    try {
        return new Intl.NumberFormat(locale, { numberingSystem: "latn" }).format(1.1).replaceAll(/\p{Nd}/gu, "") || ".";
    } catch {
        return ".";
    }
};

const ONE_DIGIT = /^\p{Nd}$/u;

/** A decimal digit of any script as its ASCII digit: the digits of a script are contiguous, so its value is the distance from the start of the run, modulo ten. */
const asciiDigits = (text: string): string =>
    text.replaceAll(/\p{Nd}/gu, (digit) => {
        let start = digit.codePointAt(0) as number;
        const at = start;

        while (start > 0 && ONE_DIGIT.test(String.fromCodePoint(start - 1))) {
            start -= 1;
        }

        return String((at - start) % 10);
    });

/**
 * A number as typed in a locale: optional sign, digits and at most one separator of that locale. Nothing else is a number (no `0x10`, no `1e9`,
 * no grouping, no other separator): the result is `NaN`, which the rules refuse.
 */
export const parseTypedNumber = (text: string, locale?: string): number => {
    const separator = decimalSeparatorOf(locale);
    const typed = asciiDigits(text.trim());
    const escaped = separator.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);

    return new RegExp(`^[+-]?(?:[0-9]+(?:${escaped}[0-9]*)?|${escaped}[0-9]+)$`, "u").test(typed) ? Number(typed.replace(separator, ".")) : NaN;
};

/** A number as the box shows it in a locale: no grouping, the locale's separator, and every digit, so a default left alone is sent as it came. */
const typedNumber = (value: number, locale: string | undefined): string =>
    new Intl.NumberFormat(locale, { maximumSignificantDigits: 21, numberingSystem: "latn", useGrouping: false }).format(value);

const LOCAL_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?$/u;

/**
 * What a local box's text is as an answer: a time with its zone (`Z`), as the agent's schema asks. A browser's box gives `YYYY-MM-DDTHH:mm`; a phone's
 * text field is typed, so a space for the `T` is taken too. The shape is checked here, not left to `Date` (engines differ on what they accept and a
 * date that does not exist must not roll over). Empty when it is not a time.
 */
export const fromLocalDateTime = (value: string): string => {
    const match = LOCAL_DATE_TIME.exec(value.trim());

    if (!match || !isDate(match[1] ?? "") || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4] ?? 0) > 59) {
        return "";
    }

    const at = new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4] ?? "00"}${match[5] ?? ""}`);

    return Number.isNaN(at.getTime()) ? "" : at.toISOString();
};

/**
 * What a date-time box holds as an answer. One that still shows the field's default IS the default: a local time can name two moments (the hour a
 * clock is set back), and reading it again could pick the other one.
 */
const dateTimeAnswer = (field: HostQuestionField, text: string): string => {
    const fallback = field.default;

    return typeof fallback === "string" && text !== "" && text === toLocalDateTime(fallback) ? fallback : fromLocalDateTime(text);
};

const draftOf = (field: HostQuestionField, locale: string | undefined): FieldDraft => {
    const fallback = field.default;

    switch (field.kind) {
        case "boolean": {
            return { picks: [], text: "", ...(typeof fallback === "boolean" && { bool: fallback }) };
        }
        case "choice":
        case "multi_choice": {
            return { picks: Array.isArray(fallback) ? fallback : [], text: "" };
        }
        case "text": {
            const text = typeof fallback === "string" ? fallback : "";

            return { picks: [], text: field.format === "date-time" ? toLocalDateTime(text) : text };
        }
        default: {
            return { picks: [], text: typeof fallback === "number" ? typedNumber(fallback, locale) : "" };
        }
    }
};

/** The draft a form starts with: each field's default, nothing else. */
export const initialDraft = (fields: ReadonlyArray<HostQuestionField>, locale?: string): QuestionDraft =>
    Object.fromEntries(fields.map((field) => [field.id, draftOf(field, locale)]));

/** The value a field's draft stands for, or `undefined` when it is unanswered. A number that is not one (by the locale's own way of writing it) is `NaN`, which the rules refuse. */
const valueOfDraft = (field: HostQuestionField, draft: FieldDraft | undefined, locale?: string): HostAnswerValue | undefined => {
    if (!draft) {
        return undefined;
    }

    switch (field.kind) {
        case "boolean": {
            return draft.bool;
        }
        case "choice":
        case "multi_choice": {
            return draft.picks.length > 0 ? draft.picks : undefined;
        }
        case "text": {
            const text = field.format === "date-time" ? dateTimeAnswer(field, draft.text) : draft.text;

            return text === "" ? undefined : text;
        }
        default: {
            const typed = draft.text.trim();

            return typed === "" ? undefined : parseTypedNumber(typed, locale);
        }
    }
};

/** What is wrong with each field, by id, as the backend would judge it. A field with nothing wrong is absent. */
export const draftProblems = (fields: ReadonlyArray<HostQuestionField>, draft: QuestionDraft, locale?: string): Record<string, AnswerProblemCode> => {
    const problems: Record<string, AnswerProblemCode> = {};

    for (const field of fields) {
        const typed = field.kind === "text" && field.format === "date-time" ? (draft[field.id]?.text ?? "") : "";
        const value = valueOfDraft(field, draft[field.id], locale);

        if (value === undefined) {
            // Text a date-time box holds that is not a time is a wrong format, not an empty answer. (An INCOMPLETE native date box reads as ""; the card finds that out from the control, `validity.badInput`.)
            if (typed !== "" || field.required) {
                problems[field.id] = typed === "" ? "required" : "wrong_format";
            }

            continue;
        }

        const code = valueProblem(field, value);

        if (code !== undefined) {
            problems[field.id] = code;
        }
    }

    return problems;
};

/** The answers to send, in the form's order: only the fields that have one. */
export const answersOfDraft = (fields: ReadonlyArray<HostQuestionField>, draft: QuestionDraft, locale?: string): HostAnswer[] =>
    fields.flatMap((field) => {
        const value = valueOfDraft(field, draft[field.id], locale);

        return value === undefined ? [] : [{ id: field.id, value }];
    });

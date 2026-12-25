/** The steps that wait: for a person's answer, or for a time. Pure; the editor reads the limits (`@neore/backend/workflow/wait-shape`). */
import { type Checked, fillPlaceholders } from "./value-schema";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export const MAX_WAIT_MINUTES = 30 * 24 * 60;
/** How long a question waits when the step does not say: 7 days. */
export const DEFAULT_ANSWER_HOURS = 7 * 24;
export const MAX_ANSWER_HOURS = 30 * 24;
export const MAX_CHOICES = 10;
export const MAX_CHOICE_LENGTH = 200;
export const MAX_ANSWER_LENGTH = 10_000;
const MAX_QUESTION_LENGTH = 4000;

export interface AskStepData {
    /** Absent: only when there are no choices. */
    allowText?: boolean;
    choices?: string[];
    label?: string;
    /** After the time is up: fail the run (the default), or go on with `{ answered: false }`. */
    onTimeout?: "continue" | "fail";
    /** With `{{placeholders}}`. */
    question?: string;
    timeoutHours?: number;
}

export interface WaitStepData {
    label?: string;
    minutes?: number;
    mode?: "duration" | "until";
    /** An ISO date and time with its offset. */
    until?: string;
}

export interface StepQuestion {
    allowText: boolean;
    choices: string[];
    text: string;
}

const choicesOf = (data: AskStepData): string[] => (data.choices ?? []).map((choice) => choice.trim()).filter((choice) => choice !== "");

const isWithin = (value: unknown, max: number): value is number => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= max;

/** Why a waiting step cannot run as it is set up, or `undefined`. */
export const waitSetupProblem = (type: string, raw: unknown, now: number = Date.now()): string | undefined => {
    if (type === "ask") {
        const data = raw as AskStepData;
        const choices = choicesOf(data);

        if (!data.question?.trim()) {
            return "it has no question";
        }

        if (choices.length > MAX_CHOICES || choices.some((choice) => choice.length > MAX_CHOICE_LENGTH) || new Set(choices).size !== choices.length) {
            return `it can offer at most ${String(MAX_CHOICES)} different answers of up to ${String(MAX_CHOICE_LENGTH)} characters`;
        }

        return data.timeoutHours === undefined || isWithin(data.timeoutHours, MAX_ANSWER_HOURS) ? undefined : "it can wait at most 30 days for an answer";
    }

    const data = raw as WaitStepData;

    if (data.mode === "until") {
        const at = Date.parse(data.until ?? "");

        if (Number.isNaN(at)) {
            return "it has no date to wait for";
        }

        return at > now + MAX_WAIT_MINUTES * MINUTE_MS ? "its date is more than 30 days away" : undefined;
    }

    return isWithin(data.minutes, MAX_WAIT_MINUTES) ? undefined : "it needs a time to wait, at most 30 days";
};

/** What an ask step puts to its owner, and until when. */
export const questionOf = (data: AskStepData, values: Readonly<Record<string, unknown>>, now: number): Checked<{ dueAt: number; question: StepQuestion }> => {
    const filled = fillPlaceholders(data.question ?? "", values);

    if (!filled.ok) {
        return filled;
    }

    const choices = choicesOf(data);

    return {
        ok: true,
        value: {
            dueAt: now + (data.timeoutHours ?? DEFAULT_ANSWER_HOURS) * HOUR_MS,
            question: { allowText: data.allowText ?? choices.length === 0, choices, text: filled.value.slice(0, MAX_QUESTION_LENGTH) },
        },
    };
};

/** When a wait step goes on. A date further away than a step may wait is refused, one in the past goes on at once. */
export const wakeTimeOf = (data: WaitStepData, now: number): Checked<number> => {
    const at = data.mode === "until" ? Date.parse(data.until ?? "") : now + (data.minutes ?? 0) * MINUTE_MS;

    return Number.isNaN(at) || at > now + MAX_WAIT_MINUTES * MINUTE_MS ? { error: "The step can wait at most 30 days.", ok: false } : { ok: true, value: at };
};

interface StepAnswer {
    choice?: string;
    text?: string;
}

/** The answer as the step's result, or why the question does not take it. */
export const answerOf = (question: StepQuestion, answer: StepAnswer): Checked<{ answered: true; choice?: string; text?: string }> => {
    const text = answer.text?.trim() ?? "";

    if (answer.choice !== undefined && !question.choices.includes(answer.choice)) {
        return { error: "That is not one of the answers offered.", ok: false };
    }

    if (text !== "" && !question.allowText) {
        return { error: "This question only takes one of the answers offered.", ok: false };
    }

    if (answer.choice === undefined && text === "") {
        return { error: "The answer is empty.", ok: false };
    }

    return { ok: true, value: { answered: true, ...(answer.choice !== undefined && { choice: answer.choice }), ...(text !== "" && { text }) } };
};

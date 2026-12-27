import type { useLingui } from "@lingui/react/macro";

import { isTeamPlanRequired, TEAM_PLAN_REQUIRED } from "@/features/team-plan/lib/team-plan-error";

import { errorMessageOf, GENERAL_ERROR, TOO_MANY_REQUESTS } from "./error-messages";

const EMAIL_ADDRESS_RE = /^[^\s@]+@[^\s@][^\s.@]*\.[^\s@]+$/;

export const isValidEmail = (email: string) => EMAIL_ADDRESS_RE.test(email);

/**
 * Converts error codes from SNAKE_CASE to camelCase
 * Example: INVALID_TWO_FACTOR_COOKIE -> invalidTwoFactorCookie.
 */
export const errorCodeToCamelCase = (errorCode: string): string => errorCode.toLowerCase().replaceAll(/_([a-z])/g, (_, char) => char.toUpperCase());

/** What starts with a code (`D1_ERROR: …`, `FORBIDDEN`) or carries a stack is written for a log. */
const FOR_A_LOG_RE = /^[A-Z\d]+_[A-Z\d_]+\b|^[A-Z\d]+$|\n {4}at /;

/** The bare name of a status says nothing a person can act on. */
const STATUS_NAME_RE = /^(?:bad request|forbidden|internal server error|not found|request failed|unauthorized|unknown error)\.?$/i;

/** The server's own message, when it is one for a person. */
const readableMessage = (message: unknown): string | undefined => {
    const text = typeof message === "string" ? message.trim() : "";

    return text === "" || FOR_A_LOG_RE.test(text) || STATUS_NAME_RE.test(text) ? undefined : text;
};

type ErrorFields = { code?: unknown; error?: unknown; message?: unknown; status?: unknown; statusText?: unknown };

/**
 * What to tell a person about an error: our own words for its code, else the server's message, else a general sentence. Never empty.
 *
 * `t` takes descriptors here, not a template: the macro lowers a template only where it sees `useLingui()`, and a template
 * given to a `t` that came as an argument is an empty string once compiled.
 */
export const getLocalizedError = ({ error, t }: { error: unknown; t: ReturnType<typeof useLingui>["t"] }): string => {
    if (typeof error === "string") {
        return t(errorMessageOf(error) ?? GENERAL_ERROR);
    }

    // An error of the browser itself (a failed `fetch`, a bug) has words for a developer.
    if (typeof error !== "object" || error === null || error instanceof TypeError) {
        return t(GENERAL_ERROR);
    }

    // A Lunora refusal carries its code in `data.code`, which is not read below, and an English text.
    if (isTeamPlanRequired(error)) {
        return t(errorMessageOf(TEAM_PLAN_REQUIRED) ?? GENERAL_ERROR);
    }

    const outer = error as ErrorFields;
    // better-auth's client wraps what the server answered; without an answer its message is the status text.
    const { code, message } = typeof outer.error === "object" && outer.error !== null ? (outer.error as ErrorFields) : outer;
    const words = typeof code === "string" ? errorMessageOf(code) : outer.status === 429 && TOO_MANY_REQUESTS;

    return (words && t(words)) || (message !== outer.statusText && readableMessage(message)) || t(GENERAL_ERROR);
};

export const getKeyByValue = <T extends Record<string, unknown>>(object: T, value?: T[keyof T]): keyof T | undefined =>
    (Object.keys(object) as (keyof T)[]).find((key) => object[key] === value);

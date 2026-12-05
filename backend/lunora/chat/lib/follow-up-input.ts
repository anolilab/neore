/**
 * What a follow-up the agent proposes must look like, as one pure check shared by the tool's input schema (so a call that
 * fails it never reaches an approval card) and by the write that creates the automation (which does not trust the tool).
 *
 * The text the person approves on the card is the text that is stored, byte for byte: nothing is cleaned or redacted
 * between the two. A proposal whose text would change when stored (hidden characters) or that carries a secret is refused
 * instead, so the card can never show something other than what will run later with no person present.
 */
import { stripHiddenText } from "@neore/ai/utils";

import { containsSecret } from "../../lib/secret-redaction";
import { TASK_INSTRUCTIONS_MAX, TASK_SCHEDULE_MAX, TASK_TITLE_MAX } from "../../tasks/logic";
import { findNextCronTime, isHourlyOrSlowerCronExpression, isValidCronExpression } from "../../triggers/schedule";

export const SCHEDULE_FOLLOW_UP_TOOL_NAME = "scheduleFollowUp";

/** Active automations the agent created for one person: recurring tasks and switched-on reminders together. */
export const MAX_AGENT_AUTOMATIONS = 10;

/** The furthest a reminder may be set, the same bound a time watcher has (`triggers/event-sources/types.ts`). */
const FOLLOW_UP_MAX_AHEAD_MS = 5 * 365 * 24 * 60 * 60 * 1000;

/** Under a minute ahead is not a reminder the watcher can honour: its checks run on the minute tick. */
const FOLLOW_UP_MIN_AHEAD_MS = 60 * 1000;

type FollowUpKind = "reminder" | "task";

export interface FollowUpInput {
    /** Recurring task: a 5-field cron in UTC. */
    cron?: string;
    instructions: string;
    kind: FollowUpKind;
    title: string;
    /** Reminder: an ISO 8601 instant with an explicit offset (`2026-12-11T09:00:00+01:00`) or `Z`. */
    when?: string;
}

const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u;

/** The instant an ISO string with an explicit offset names, or `undefined` for anything else (a local time with no offset is refused: it has no instant). */
export const parseFollowUpInstant = (when: string): number | undefined => {
    if (!ISO_INSTANT_RE.test(when)) {
        return undefined;
    }

    const at = Date.parse(when);

    return Number.isNaN(at) ? undefined : at;
};

const textProblem = (label: string, text: string, max: number): string | undefined => {
    if (text.trim() === "") {
        return `${label} is required`;
    }

    if (text !== text.trim()) {
        return `${label} must not start or end with whitespace`;
    }

    if (text.length > max) {
        return `${label} must be ${String(max)} characters or less`;
    }

    if (stripHiddenText(text).removed > 0) {
        return `${label} holds hidden characters, which are never stored`;
    }

    if (containsSecret(text)) {
        return `${label} looks like it holds a secret (a key, token or password). Leave it out: a stored prompt is never the place for one`;
    }

    return undefined;
};

/**
 * Why a proposal cannot be stored as written, or `undefined` when it can. `now` is the instant a reminder is judged against.
 * The schedule is checked by the rules the task and trigger paths apply, so the write itself cannot refuse what this passed.
 */
export const followUpProblem = (input: FollowUpInput, now: number): string | undefined => {
    const problem = textProblem("The title", input.title, TASK_TITLE_MAX) ?? textProblem("The instructions", input.instructions, TASK_INSTRUCTIONS_MAX);

    if (problem !== undefined) {
        return problem;
    }

    if (input.kind === "reminder") {
        if (input.cron !== undefined || input.when === undefined) {
            return "A reminder takes `when` (an ISO 8601 time with its offset) and no `cron`";
        }

        const at = parseFollowUpInstant(input.when);

        if (at === undefined) {
            return "`when` must be an ISO 8601 time with an explicit offset, such as 2026-12-11T09:00:00+01:00 or 2026-12-11T08:00:00Z";
        }

        if (at < now + FOLLOW_UP_MIN_AHEAD_MS) {
            return "`when` must be at least a minute from now";
        }

        return at > now + FOLLOW_UP_MAX_AHEAD_MS ? "`when` must be within the next five years" : undefined;
    }

    if (input.when !== undefined || input.cron === undefined) {
        return "A recurring task takes `cron` (five fields, in UTC) and no `when`";
    }

    const cron = input.cron.trim();

    if (cron !== input.cron || cron.length > TASK_SCHEDULE_MAX || !isValidCronExpression(cron)) {
        return "`cron` must be a 5-field cron expression in UTC, such as 0 9 * * 1";
    }

    if (!isHourlyOrSlowerCronExpression(cron) || findNextCronTime(cron, now) === undefined) {
        return "`cron` must fire at one fixed minute, at most once an hour, and on a day that exists";
    }

    return undefined;
};

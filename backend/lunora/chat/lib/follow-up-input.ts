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
import { agentScheduleProblem, agentZoneProblem, TASK_INSTRUCTIONS_MAX, TASK_TITLE_MAX } from "../../tasks/logic";
import { FOLLOW_UP_MAX_AHEAD_MS, FOLLOW_UP_MIN_AHEAD_MS, parseFollowUpInstant } from "./follow-up-time";

export const SCHEDULE_FOLLOW_UP_TOOL_NAME = "scheduleFollowUp";

/** Active automations the agent created for one person: recurring tasks and switched-on reminders together. */
export const MAX_AGENT_AUTOMATIONS = 10;

/** The chat and the call a follow-up was proposed in, kept on the task or trigger it makes. */
export interface AgentOrigin {
    /** A coding agent on the person's computer proposed it, which reads files anyone may have written: its runs are told nothing of the person's. */
    fromComputer?: true;
    sourceThreadId: string;
    sourceToolCallId: string;
}

type FollowUpKind = "reminder" | "task";

export interface FollowUpInput {
    /** Recurring task: a 5-field cron, read in `timezone`. */
    cron?: string;
    instructions: string;
    kind: FollowUpKind;
    /** Recurring task: the IANA zone `cron` is meant in. */
    timezone?: string;
    title: string;
    /** Reminder: an ISO 8601 instant with an explicit offset (`2026-12-11T09:00:00+01:00`) or `Z`. */
    when?: string;
}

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
        // A `timezone` beside it is let be and not stored: the offset already says which instant is meant.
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
        return "A recurring task takes `cron` (five fields) with its `timezone`, and no `when`";
    }

    const zoneProblem = agentZoneProblem(input.timezone);

    if (zoneProblem !== undefined) {
        return zoneProblem;
    }

    const cron = input.cron.trim();

    // Stored as given: the card shows the schedule as the call named it, so one that trimming would change is refused.
    return cron === input.cron ? agentScheduleProblem(cron, now, input.timezone) : "The schedule must not start or end with whitespace";
};

export { parseFollowUpInstant } from "./follow-up-time";

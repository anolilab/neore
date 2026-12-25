/** What the pull request screens say of an answer. Pure: the tables are in `text.ts`. */
import { fill } from "@/chat/collections/text";

import type { HostFailure } from "./ask-host";
import type { ConversationText } from "./conversation-text";
import type { ChecksAnswer, PullRequestInfo } from "./pull-requests-api";
import type { PullRequestText } from "./text";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** How old what is shown is: in minutes within the hour, then the moment itself, with its date once that was another day. */
export const ageWords = (readAt: number, now: number, text: PullRequestText, format: { locale?: string; timeZone?: string } = {}): string => {
    const age = now - readAt;

    if (age < MINUTE_MS) {
        return text.ageNow;
    }

    if (age < HOUR_MS) {
        return fill(text.ageMinutes, { count: Math.floor(age / MINUTE_MS) });
    }

    const { locale, timeZone } = format;
    const day = new Intl.DateTimeFormat("en-CA", { dateStyle: "short", timeZone });
    const isToday = day.format(readAt) === day.format(now);
    const when = new Intl.DateTimeFormat(locale, { ...!isToday && { day: "numeric", month: "short" }, hour: "numeric", minute: "2-digit", timeZone });

    return fill(text.ageAt, { when: when.format(readAt) });
};

export const failureWords = (failure: HostFailure, host: string, text: PullRequestText): string => fill(text.failures[failure], { host });

/** Why a small write on the host (a reply, a resolved conversation, a viewed mark) did not go through, or that it may have. */
export const writeWords = (
    answer: { reason: string | null; status: "rejected" } | { status: HostFailure } | { status: "unconfirmed" },
    host: string,
    text: ConversationText,
    common: PullRequestText,
): string => {
    if (answer.status === "unconfirmed") {
        return fill(text.unconfirmed, { host });
    }

    if (answer.status === "rejected") {
        // The host's own reason is untrusted text, shown as it is.
        return answer.reason === null ? fill(text.refused, { host }) : fill(text.refusedWhy, { host, reason: answer.reason });
    }

    return failureWords(answer.status, host, common);
};

/**
 * What the checks add up to, one line each. A check the host does not say is optional counts as required (the server's rule), so the
 * lines never claim more than the host said.
 */
export const checksLines = ({ checks, rollup, total }: ChecksAnswer, host: string, text: PullRequestText): string[] => {
    if (total === 0 && checks.length === 0 && rollup.waiting.length === 0) {
        return [text.checksNone];
    }

    const lines: string[] = [];

    if (rollup.state === "passing") {
        lines.push(rollup.complete ? text.checksPassing : text.checksPassingPartial);
    }

    if (rollup.failing > 0) {
        lines.push(fill(text.checksFailing, { count: rollup.failing }));
    }

    if (rollup.pending > 0) {
        lines.push(fill(text.checksPending, { count: rollup.pending }));
    }

    if (rollup.waiting.length > 0) {
        lines.push(fill(text.checksWaiting, { names: rollup.waiting.join(", ") }));
    }

    if (rollup.optionalFailing > 0) {
        lines.push(fill(text.checksOptionalFailing, { count: rollup.optionalFailing }));
    }

    if (checks.some((check) => check.required === null)) {
        lines.push(fill(text.checksUnsure, { host }));
    }

    if (total > checks.length) {
        lines.push(fill(text.checksPartial, { shown: checks.length, total }));
    }

    return lines;
};

export const requirementWords = (required: boolean | null, text: PullRequestText): string => {
    if (required === null) {
        return text.requiredUnknown;
    }

    return required ? text.required : text.optional;
};

/** A draft is open too: its own word says more. */
export const stateWords = ({ draft, state }: Pick<PullRequestInfo, "draft" | "state">, text: PullRequestText): string => {
    if (draft && state === "open") {
        return text.draft;
    }

    return text.states[state];
};

/** The first line of a commit message: its subject. */
export const commitSubject = (message: string): string => message.split("\n", 1)[0] ?? "";

export const shortSha = (sha: string): string => sha.slice(0, 7);

/**
 * The answer to a `session/request_permission`: the person's, asked on the terminal, or a denial. Only a selection of the
 * agent's allow-once option is approval; every other path (no terminal, no answer, a withdrawn question, anything but `y` or
 * `yes`) picks its reject-once option or, when it offers none, a cancel.
 */
// eslint-disable-next-line import/no-extraneous-dependencies -- bundled into `dist`, as in `commands.ts`: the CLI installs nothing
import { answerableOptions, isPlanLike } from "@neore/ai/utils/permission-options";

import type { Context } from "../commands";
import { CONFIRM_ANSWERS } from "../commands";
import { isRecord } from "./acp";
import type { Transcript } from "./transcript";

/** The most of a request that is shown to the person: a request longer than this is denied, never approved unseen. */
export const MAX_SHOWN_CHARS = 20_000;

/** The deepest nesting that is shown: written out, every level is indented further, so depth costs more than length says. */
const MAX_DEPTH = 32;

const QUESTION = "Allow once? [y/N] ";

interface Option {
    /** The option as the agent sent it. */
    asSent: Record<string, unknown>;
    kind: string;
    name: string;
    optionId: string;
}

/** The option the question means when it says "Allow once" and nothing else. */
const PLAIN_ALLOW = { kind: "allow_once", name: "Allow once", optionId: "allow" };

const isPlainAllow = (option: Record<string, unknown>): boolean =>
    Object.keys(option).length === Object.keys(PLAIN_ALLOW).length && Object.entries(PLAIN_ALLOW).every(([name, value]) => option[name] === value);

/** None when one of them cannot be read: its id may be another's. */
const optionsOf = (value: unknown): Option[] => {
    const sent: unknown[] = Array.isArray(value) ? value : [];
    const options = sent.flatMap((option: unknown) =>
        isRecord(option) && typeof option["optionId"] === "string" && typeof option["kind"] === "string"
            ? [{ asSent: option, kind: option["kind"], name: typeof option["name"] === "string" ? option["name"] : "", optionId: option["optionId"] }]
            : [],
    );

    return options.length === sent.length ? options : [];
};

/** The answers a client can give to a request, in the agent's own option ids. */
export interface Verdict {
    /** Missing when the agent offers no way to allow the call once, or several, which the question could not tell apart. */
    allow?: unknown;
    /** The agent's allow option as it was sent, when it is anything but the plain "Allow once": another name or id, or more in it. */
    allowOption?: Record<string, unknown>;
    cancelled: unknown;
    /** Its reject-once option or, when it offers none, a cancel. */
    decline: unknown;
}

export const verdictsOf = (params: Record<string, unknown>): Verdict => {
    const call = isRecord(params["toolCall"]) ? params["toolCall"] : {};
    const input = isRecord(call["rawInput"]) ? call["rawInput"] : {};
    // An option that ends the agent's permission checks is never approval, whatever it is called on the line below.
    const offered = answerableOptions(
        optionsOf(params["options"]),
        isPlanLike({ command: input["command"] ?? input["cmd"], kind: call["kind"], plan: input["plan"] }),
    );
    const [allow, ...otherAllows] = offered.filter((option) => option.kind === "allow_once");
    const reject = offered.find((option) => option.kind === "reject_once");
    const cancelled = { outcome: { outcome: "cancelled" } };
    const selected = (option: Option): unknown => {
        return { outcome: { optionId: option.optionId, outcome: "selected" } };
    };

    return {
        ...(allow && otherAllows.length === 0 && { allow: selected(allow) }),
        ...(allow && !isPlainAllow(allow.asSent) && { allowOption: allow.asSent }),
        cancelled,
        decline: reject ? selected(reject) : cancelled,
    };
};

export interface Question {
    /** A terminal where a person can see the question and answer it. */
    canAsk: boolean;
    /** Ctrl-C or Ctrl-D at the question. */
    onInterrupted: () => void;
    readLine: Context["readLine"];
    sessionId: string | undefined;
    /** Ends the question when the request does (the turn ended, the agent stopped, no answer in time). */
    signal: AbortSignal;
    transcript: Transcript;
}

/** Whether a number in `value` was changed by reading it: too large to be exact, so what would be shown is not what was sent. */
const hasInexactNumber = (value: unknown): boolean => {
    if (typeof value === "number") {
        return !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER;
    }

    return typeof value === "object" && value !== null && Object.values(value).some((part) => hasInexactNumber(part));
};

/** Whether `value` is nested deeper than `limit`. Without recursion: what it is asked about may be deeper than the stack. */
const isDeeperThan = (value: unknown, limit: number): boolean => {
    let level: unknown[] = [value];
    let depth = 0;

    while (level.length > 0 && depth <= limit) {
        level = level.flatMap((part) => (typeof part === "object" && part !== null ? Object.values(part) : []));
        depth += 1;
    }

    return level.length > 0;
};

export const tooLong = (length: number): string =>
    `the request is ${String(length)} characters, more than the ${String(MAX_SHOWN_CHARS)} that can be shown whole`;

/** Why a request cannot be shown as it was sent, found before any of it is written out: the work of that is the agent's to choose. */
export const whyNotShown = (params: Record<string, unknown>): string | undefined => {
    if (isDeeperThan(params, MAX_DEPTH)) {
        return `the request is nested more than ${String(MAX_DEPTH)} levels deep`;
    }

    const { length } = JSON.stringify(params);

    // Written out it is longer still; the exact length is looked at then.
    if (length > MAX_SHOWN_CHARS * 4) {
        return tooLong(length);
    }

    return hasInexactNumber(params) ? "the request holds a number that cannot be shown exactly" : undefined;
};

/** The parts of a call that only keep the books, as long as they are a plain word. */
const BOOKKEEPING = new Set(["kind", "status", "toolCallId"]);
const PLAIN_WORD = /^[\w.:-]{1,128}$/u;

/** What the question does not show by itself: it is added as data, so nothing the agent sent is missing. */
const isLeftOver = (name: string, value: unknown): boolean => {
    const isPlainWord = typeof value === "string" && PLAIN_WORD.test(value);

    return name !== "title" && name !== "rawInput" && !(isPlainWord && BOOKKEEPING.has(name));
};

export const decide = async (params: Record<string, unknown>, question: Question): Promise<unknown> => {
    const { canAsk, onInterrupted, readLine, sessionId, signal, transcript } = question;
    const { allow, allowOption, decline: denied } = verdictsOf(params);
    const reason = whyNotShown(params);

    if (reason !== undefined) {
        transcript.note(`denied: ${reason}`);

        return denied;
    }

    const call = isRecord(params["toolCall"]) ? params["toolCall"] : {};
    const title = typeof call["title"] === "string" ? call["title"] : JSON.stringify(call["title"] ?? "");

    if (!allow || !canAsk || params["sessionId"] !== sessionId) {
        transcript.note(`denied: ${transcript.inline(title)}${canAsk ? "" : " (no terminal to ask on)"}`);

        return denied;
    }

    const input = JSON.stringify(call["rawInput"] ?? null, null, 2);
    const rest = Object.entries(call).filter(([name, value]) => isLeftOver(name, value));
    const more = rest.length === 0 ? "" : JSON.stringify(Object.fromEntries(rest), null, 2);
    const length = title.length + input.length + more.length;

    if (length > MAX_SHOWN_CHARS) {
        transcript.note(`denied: ${tooLong(length)}`);

        return denied;
    }

    transcript.note("The agent asks to run the following (every line it wrote starts with |, and with |+ where it goes on):");
    transcript.quote(title);
    transcript.quote(input);

    if (more !== "") {
        transcript.quote(more);
    }

    if (allowOption !== undefined) {
        transcript.note("Allowing it means this option of the agent's:");
        transcript.quote(JSON.stringify(allowOption, null, 2));
    }

    const answer = await readLine(QUESTION, { discardTyped: true, signal });

    if (signal.aborted) {
        transcript.note(`The question was withdrawn: ${String(signal.reason)}.`);

        return denied;
    }

    if (answer === null) {
        onInterrupted();

        return denied;
    }

    return CONFIRM_ANSWERS.has(answer.trim().toLowerCase()) ? allow : denied;
};

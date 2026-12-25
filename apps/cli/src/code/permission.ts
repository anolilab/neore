/**
 * The answer to a `session/request_permission`: the person's, asked on the terminal, or a denial. Only a selection of the
 * agent's allow-once option is approval; every other path (no terminal, no answer, a withdrawn question, anything but `y` or
 * `yes`) picks its reject-once option or, when it offers none, a cancel.
 */
import type { Context } from "../commands";
import { CONFIRM_ANSWERS } from "../commands";
import { isRecord } from "./acp";
import type { Transcript } from "./transcript";

/** The most of a request that is shown to the person: a request longer than this is denied, never approved unseen. */
export const MAX_SHOWN_CHARS = 20_000;

const QUESTION = "Allow once? [y/N] ";

const ALLOW_NAME = "Allow once";

interface Option {
    kind: string;
    /** The agent's words for it, or that it has none. */
    name: string;
    optionId: string;
}

const optionsOf = (value: unknown): Option[] =>
    Array.isArray(value)
        ? value.flatMap((option: unknown) =>
              isRecord(option) && typeof option["optionId"] === "string" && typeof option["kind"] === "string"
                  ? [{ kind: option["kind"], name: typeof option["name"] === "string" ? option["name"] : "(no name)", optionId: option["optionId"] }]
                  : [],
          )
        : [];

/** The answers a client can give to a request, in the agent's own option ids. */
export interface Verdict {
    /** Missing when the agent offers no way to allow the call once, or several, which the question could not tell apart. */
    allow?: unknown;
    /** What the agent calls its allow option, when it is not the plain "Allow once" the question says for it. */
    allowName?: string;
    cancelled: unknown;
    /** Its reject-once option or, when it offers none, a cancel. */
    decline: unknown;
}

export const verdictsOf = (params: Record<string, unknown>): Verdict => {
    const offered = optionsOf(params["options"]);
    const [allow, ...otherAllows] = offered.filter((option) => option.kind === "allow_once");
    const reject = offered.find((option) => option.kind === "reject_once");
    const cancelled = { outcome: { outcome: "cancelled" } };
    const selected = (option: Option): unknown => {
        return { outcome: { optionId: option.optionId, outcome: "selected" } };
    };

    return {
        ...(allow && otherAllows.length === 0 && { allow: selected(allow) }),
        ...(allow && allow.name !== ALLOW_NAME && { allowName: allow.name }),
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
export const hasInexactNumber = (value: unknown): boolean => {
    if (typeof value === "number") {
        return !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER;
    }

    return typeof value === "object" && value !== null && Object.values(value).some((part) => hasInexactNumber(part));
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
    const { allow, allowName, decline: denied } = verdictsOf(params);
    const call = isRecord(params["toolCall"]) ? params["toolCall"] : {};
    const title = typeof call["title"] === "string" ? call["title"] : JSON.stringify(call["title"] ?? "");

    if (!allow || !canAsk || params["sessionId"] !== sessionId) {
        transcript.note(`denied: ${transcript.inline(title)}${canAsk ? "" : " (no terminal to ask on)"}`);

        return denied;
    }

    if (hasInexactNumber(params)) {
        transcript.note("denied: the request holds a number that cannot be shown exactly");

        return denied;
    }

    const input = JSON.stringify(call["rawInput"] ?? null, null, 2);
    const rest = Object.entries(call).filter(([name, value]) => isLeftOver(name, value));
    const more = rest.length === 0 ? "" : JSON.stringify(Object.fromEntries(rest), null, 2);
    const length = title.length + input.length + more.length;

    if (length > MAX_SHOWN_CHARS) {
        transcript.note(`denied: the request is ${String(length)} characters, more than the ${String(MAX_SHOWN_CHARS)} that can be shown whole`);

        return denied;
    }

    transcript.note("The agent asks to run the following (every line it wrote starts with |):");
    transcript.quote(title);
    transcript.quote(input);

    if (more !== "") {
        transcript.quote(more);
    }

    if (allowName !== undefined) {
        transcript.note("Its words for allowing it:");
        transcript.quote(allowName);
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

/** What the code a turn that nobody typed ended with (`persistentStreams.hostKeyFailure`) says to whoever waits for it: a caller with an API key, a task of the person's. */
import { CUT_TEXT, HOST_STOP_TEXT, type turnFailureOf } from "./host-stop";
import { type OriginKind, type OriginRefusal, originRefusalOf, refusalText } from "./origin";

const AGENT_FAILED = "The agent stopped with an error. The chat says which one.";

/** Of each code beside the refusals. The computer's own words can name its folders and its user: they stay in the chat, which the person reads. */
export const RUN_FAILURE_TEXT: Readonly<Record<NonNullable<ReturnType<typeof turnFailureOf>>["code"], string>> = {
    ...CUT_TEXT,
    ...HOST_STOP_TEXT,
    failed: AGENT_FAILED,
    not_sent: "The agent never got the message, so it can be sent again.",
    usage_limit: "The agent stopped at the usage limit of its account.",
};

/** What the person can do about a refusal, where its own words do not say. */
const WHAT_TO_DO: Partial<Record<OriginRefusal, string>> = {
    project_untrusted: "The person looks at it under Coding agents in the Neore window there, then it can be sent again.",
    web_search_on:
        "The person quits Neore on the computer and opens it again, then it can be sent again, or it goes to a new chat. If a new chat says this too, the agent there needs an update.",
};

/** `mode`: beside `agent_mode`, the name of the one the person is to choose. */
export const textOfCode = ({ code, mode }: { code: string; mode?: string }, kind: OriginKind): string => {
    const refusal = originRefusalOf(code);
    const failure = Object.hasOwn(RUN_FAILURE_TEXT, code) ? RUN_FAILURE_TEXT[code as keyof typeof RUN_FAILURE_TEXT] : AGENT_FAILED;
    const text = refusal === undefined ? failure : [refusalText(refusal, kind), WHAT_TO_DO[refusal]].filter(Boolean).join(" ");

    return mode === undefined ? text : `${text} Choose the mode ${mode} for this chat in the Neore window on the computer, then send again.`;
};

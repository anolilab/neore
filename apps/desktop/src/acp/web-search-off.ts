/**
 * Codex runs commands without asking in the mode this app takes for its asking one (`asking-mode.ts`): they can change nothing and reach no network, but they read whatever
 * the person's account reads, and web search would take that off the computer. So a process started for what nobody typed is started with web search off, and
 * codex-acp gets such a prompt in no other. Measured: `docs/agents/acp-key-chats.md`, "Web search".
 */
import { isRecord } from "./child-updates";
import type { Handshake } from "./protocol";
import { isFrom } from "./without-project";

const CODEX = "@agentclientprotocol/codex-acp";
const MIN_VERSION = "2.18.0";

/** Reach other services and pages too, and can be switched off in the same place. Not measured: Codex offers none of them without a ChatGPT sign-in. */
const FEATURES_OFF = ["apps", "browser_use", "browser_use_external", "computer_use", "image_generation", "in_app_browser", "plugins"];

/** What of the person's own entries could say otherwise, also written with dots: those are laid over ours. */
const REPLACED = /^(?:features|profiles?|web_search)(?:$|\.)/u;

const configOf = (current: string | undefined): string | undefined => {
    let config: unknown;

    try {
        config = current === undefined ? {} : JSON.parse(current);
    } catch {
        return undefined;
    }

    if (!isRecord(config)) {
        return undefined;
    }

    const entries = Object.entries(config);
    const dotted = entries.filter(([key]) => key.startsWith("features.")).map(([key, value]) => [key.slice("features.".length), value]);

    return JSON.stringify({
        ...Object.fromEntries(entries.filter(([key]) => !REPLACED.test(key))),
        features: {
            ...(isRecord(config.features) && config.features),
            ...Object.fromEntries(dotted),
            ...Object.fromEntries(FEATURES_OFF.map((name) => [name, false])),
        },
        web_search: "disabled",
    });
};

export interface WebSearchOff {
    /** On top of the plan's environment. codex-acp alone reads it. */
    env: Record<string, string>;
    /** Whether the agent that answered is one that takes it. */
    isTakenBy: (agent: Pick<Handshake, "agentId" | "agentVersion">) => boolean;
}

/** Undefined when what the person set for Codex cannot be read, and so cannot be kept beside it. */
export const webSearchOff = (env: Record<string, string>): WebSearchOff | undefined => {
    const config = configOf(env.CODEX_CONFIG);

    return config === undefined
        ? undefined
        : { env: { CODEX_CONFIG: config }, isTakenBy: ({ agentId, agentVersion }) => agentId === CODEX && isFrom(agentVersion, MIN_VERSION) };
};

/** The agent that gets no prompt of an API key's, and one of a run nobody is there for only with web search off. */
export const isCodex = (agentId: string): boolean => agentId === CODEX;

/**
 * For a session that has no name of its own. codex-acp names a chat by asking the model, in a helper that takes none of what the session was started with: a
 * chat with a name gets no helper.
 */
export const SESSION_TITLE = "Neore chat";

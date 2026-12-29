import { MAKER_FILL } from "./maker-fill";
import type { MakerKey } from "./usage-series";
import { makerMeta } from "./usage-series";

/** What a coding agent's key or name says of the company behind its plan. */
const AGENT_MAKERS: ReadonlyArray<[RegExp, MakerKey]> = [
    [/claude/iu, "anthropic"],
    [/codex|chatgpt|openai/iu, "openai"],
    [/gemini/iu, "google"],
    [/grok/iu, "xai"],
];

/** The class that fills a bar in the colour of the maker behind a coding agent, or `undefined` for an agent that does not say whose it is. */
export const agentFill = ({ key, label }: { key: string; label: string }): string | undefined => {
    const maker = AGENT_MAKERS.find(([name]) => name.test(key) || name.test(label))?.[1];

    return maker && MAKER_FILL[makerMeta(maker).token];
};

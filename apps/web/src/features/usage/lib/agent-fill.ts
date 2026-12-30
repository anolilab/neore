import { MAKER_FILL } from "./maker-fill";
import type { MakerKey } from "./usage-series";
import { makerMeta } from "./usage-series";

/** What the name of a coding agent or of a model says of the company behind it. */
const NAMED_MAKERS: ReadonlyArray<[RegExp, MakerKey]> = [
    [/claude/iu, "anthropic"],
    [/codex|gpt|openai/iu, "openai"],
    [/gemini/iu, "google"],
    [/grok/iu, "xai"],
];

export const makerInName = (name: string): MakerKey | undefined => NAMED_MAKERS.find(([pattern]) => pattern.test(name))?.[1];

/** The class that fills a bar in the colour of the maker behind a coding agent, or `undefined` for an agent that does not say whose it is. */
export const agentFill = ({ key, label }: { key: string; label: string }): string | undefined => {
    const maker = makerInName(`${key} ${label}`);

    return maker && MAKER_FILL[makerMeta(maker).token];
};

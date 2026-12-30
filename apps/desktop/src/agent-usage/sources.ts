/**
 * What a person ticks as one, by the core's names (`token_usage/source.rs`): its logs are read, told of and deleted on their own. A further agent is a name here and
 * its lines in `device/window/agent-usage-sources.ts`.
 */
export const USAGE_SOURCES = ["claude_codex", "pi", "opencode"] as const;

export type UsageSource = (typeof USAGE_SOURCES)[number];

/** Its agents, by the backend's names (`agent-usage/validators.ts`). */
export const SOURCE_AGENTS: Readonly<Record<UsageSource, ReadonlyArray<string>>> = { claude_codex: ["claude", "codex"], opencode: ["opencode"], pi: ["pi"] };

export const bySource = <Value>(make: (source: UsageSource) => Value): Record<UsageSource, Value> =>
    Object.fromEntries(USAGE_SOURCES.map((source) => [source, make(source)])) as Record<UsageSource, Value>;

/** Where is kept what was told of it. The first has the name from before there were others. */
export const progressFileOf = (source: UsageSource): string => (source === "claude_codex" ? "agent-usage.json" : `agent-usage-${source}.json`);

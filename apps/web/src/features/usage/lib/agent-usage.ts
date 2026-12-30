import type { ReturnOf } from "@lunora/react";
import { MODEL_LOOKUP } from "@neore/ai/models";
import type { api } from "@neore/backend/api";

import { makerInName } from "./agent-fill";
import type { ModelInfo, UsageDayModel } from "./usage-series";

export type AgentUsage = ReturnOf<typeof api.agent_usage.functions.getAgentUsage>;

/** One day of one agent and model, in Neore or outside it. */
export type AgentUsageRow = AgentUsage["rows"][number];

export const AGENT_NAMES: Record<AgentUsageRow["agent"], string> = { claude: "Claude Code", codex: "Codex" };

/** The date some ids end with: `claude-haiku-4-5-20251001`, `gpt-4o-2024-11-20`. */
const DATE_SUFFIX = /-\d{4}-?\d{2}-?\d{2}$/;

const lettersOf = (id: string): string => id.toLowerCase().replaceAll(/[^a-z0-9]/g, "");

/** The ids of the catalogue that name a maker's own model: `anthropic/claude-opus-5.6`, and not the same model of a reseller. */
const MAKER_PREFIX = /^(?:anthropic|google|openai|x-ai)\//;

/** The makers' own models by the letters and digits of their id: an agent writes `claude-opus-5-6` for the catalogue's `anthropic/claude-opus-5.6`. */
const CATALOGUE = new Map(
    [...MODEL_LOOKUP]
        .filter(([id]) => MAKER_PREFIX.test(id))
        .map(([id, { name }]) => {
            const model = id.replace(MAKER_PREFIX, "");

            return [lettersOf(model), { id: model, name }] as const;
        }),
);

const catalogued = (model: string): { id: string; name?: string } => CATALOGUE.get(lettersOf(model.replace(DATE_SUFFIX, ""))) ?? { id: model };

/** The rows as the chart and the list of models take them: a model of each agent on its own, and every token of a prompt together. */
export const toUsageRows = (rows: AgentUsageRow[]): UsageDayModel[] =>
    rows.map((row) => {
        return {
            completionTokens: row.output,
            costMicrodollars: row.costMicrodollars,
            costMissing: row.costMissing,
            date: row.date,
            modelId: `${row.agent} ${catalogued(row.model).id}`,
            promptTokens: row.input + row.cacheRead + row.cacheWrite1h + row.cacheWrite5m,
            requestCount: row.answers,
        };
    });

/** The agent a `modelId` of {@link toUsageRows} is of. */
export const agentNameOf = (modelId: string): string => (modelId.startsWith("claude ") ? AGENT_NAMES.claude : AGENT_NAMES.codex);

/** The name and maker of a `modelId` of {@link toUsageRows}. `words` name what a computer could not: a model that is not on the price list, and none at all. */
export const agentModelInfo = (modelId: string, words: { other: string; unknown: string }): ModelInfo => {
    const model = modelId.slice(modelId.indexOf(" ") + 1);

    if (model === "other" || model === "unknown") {
        return { name: words[model] };
    }

    return { maker: makerInName(model), name: catalogued(model).name ?? model };
};

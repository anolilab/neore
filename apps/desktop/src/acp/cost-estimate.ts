/**
 * About what a session of an agent that names no cost would have cost at the maker's list prices. Codex says how many tokens a prompt
 * took when it answers (`_meta.quota.model_usage`; `codex-acp` 2.17.0, `buildQuotaMeta`) and never a price.
 *
 * An estimate, and always shown as one: the person may pay a flat plan, a prompt past a model's long-context size costs more than is
 * counted here, and so does a faster speed; the work of the agent's own sub-agents is not in its counts.
 *
 * The sum is kept on this computer by the agent's own session id, so a session that is loaded again goes on from it. A session whose
 * earlier prompts were never counted, and one with a model that has no price, gets no estimate: a part of a cost is not the cost.
 */
import { StateFile } from "../state-file";
import type { AgentPrices } from "./agent-prices";
import { isRecord } from "./child-updates";

/** What one model took in a prompt. The parts do not overlap: `input` is what was neither read from the cache nor written to it. */
export interface TurnTokens {
    cacheRead: number;
    cacheWrite: number;
    input: number;
    model: string;
    /** Thinking included. */
    output: number;
}

/** Which session a prompt belongs to. `placeId` tells the servers apart; absent on this computer. */
export interface EstimateSource {
    agentKey: string;
    /** The session was loaded: it may have had prompts before this computer counted any. */
    loaded: boolean;
    nativeSessionId: string;
    placeId?: string;
}

interface Entry {
    dollars: number;
    /** By model: what could not be priced yet. */
    unpriced: TurnTokens[];
    /** False: prompts before the first one counted are missing. */
    whole: boolean;
}

export const ESTIMATES_FILE = "agent-cost-estimates.json";

/** The most sessions kept; the ones that have been quiet longest go first. */
const MAX_SESSIONS = 1000;
const MAX_MODELS = 20;
const MAX_MODEL_CHARS = 128;

const countOf = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);

/** What a prompt's answer says it took, by model; undefined when it says nothing. */
export const turnTokensOf = (response: unknown): TurnTokens[] | undefined => {
    const { _meta: meta } = isRecord(response) ? response : {};
    const usage = isRecord(meta) && isRecord(meta.quota) ? meta.quota.model_usage : undefined;

    if (!Array.isArray(usage)) {
        return undefined;
    }

    const turns = usage.slice(0, MAX_MODELS).flatMap((entry: unknown): TurnTokens[] => {
        if (!isRecord(entry) || !isRecord(entry.token_count) || typeof entry.model !== "string" || entry.model.length > MAX_MODEL_CHARS) {
            return [];
        }

        const count = entry.token_count;

        return [
            {
                cacheRead: countOf(count.cachedInputTokens),
                cacheWrite: countOf(count.cacheWriteInputTokens),
                input: countOf(count.inputTokens),
                model: entry.model,
                output: countOf(count.outputTokens),
            },
        ];
    });

    return turns.length > 0 ? turns : undefined;
};

const isTokens = (value: unknown): value is TurnTokens =>
    isRecord(value) && typeof value.model === "string" && [value.cacheRead, value.cacheWrite, value.input, value.output].every((count) => typeof count === "number");

const isStored = (value: unknown): value is [string, Entry] =>
    Array.isArray(value)
    && typeof value[0] === "string"
    && isRecord(value[1])
    && typeof value[1].dollars === "number"
    && typeof value[1].whole === "boolean"
    && Array.isArray(value[1].unpriced)
    && value[1].unpriced.every((tokens: unknown) => isTokens(tokens));

/** `more` added to the entry of its model. */
const withTokens = (list: ReadonlyArray<TurnTokens>, more: TurnTokens): TurnTokens[] => {
    const known = list.find(({ model }) => model === more.model);

    if (known === undefined) {
        return [...list, more];
    }

    const sum = {
        cacheRead: known.cacheRead + more.cacheRead,
        cacheWrite: known.cacheWrite + more.cacheWrite,
        input: known.input + more.input,
        model: more.model,
        output: known.output + more.output,
    };

    return list.map((tokens) => (tokens === known ? sum : tokens));
};

export class CostEstimates {
    private readonly byId: Map<string, Entry>;

    private readonly file: StateFile;

    public constructor(private readonly options: { file: string; log: (message: string) => void; prices: Pick<AgentPrices, "ratesOf"> }) {
        this.file = new StateFile(options.file);
        this.byId = new Map(this.read());
    }

    /**
     * Counts what a prompt took: undefined when it took something and nobody can say how much, so the session's sum is a part from then on.
     * Answers what the session cost so far, in US dollars, or undefined while that cannot be said.
     */
    public async add({ agentKey, loaded, nativeSessionId, placeId }: EstimateSource, turns: ReadonlyArray<TurnTokens> | undefined): Promise<number | undefined> {
        const id = JSON.stringify([placeId ?? null, agentKey, nativeSessionId]);
        const entry = this.byId.get(id) ?? { dollars: 0, unpriced: [], whole: !loaded };

        // Taken in before anything is awaited: two prompts that end together are both counted.
        if (turns === undefined) {
            entry.whole = false;
        } else {
            for (const tokens of turns) {
                entry.unpriced = withTokens(entry.unpriced, tokens);
            }
        }

        // Put last: the ones that were quiet longest are the first to go.
        this.byId.delete(id);
        this.byId.set(id, entry);
        // Before the prices are asked for: an app that ends meanwhile must not go on from a sum that lacks this prompt.
        this.write();

        const models = entry.unpriced.map((tokens) => tokens.model);
        const rated = await Promise.all(models.map(async (model) => [model, await this.options.prices.ratesOf(model)] as const));

        for (const [model, rates] of rated) {
            // Read again: another prompt may have added to it, or priced it, meanwhile.
            const tokens = entry.unpriced.find((waiting) => waiting.model === model);

            if (rates !== undefined && tokens !== undefined) {
                entry.dollars
                    += (tokens.input * rates.input
                        + tokens.cacheRead * (rates.cacheRead ?? rates.input)
                        + tokens.cacheWrite * (rates.cacheWrite ?? rates.input)
                        + tokens.output * rates.output)
                    / 1_000_000;
                entry.unpriced = entry.unpriced.filter((waiting) => waiting !== tokens);
            }
        }

        this.write();

        return entry.whole && entry.unpriced.length === 0 ? entry.dollars : undefined;
    }

    /** This computer is paired with no account any more: the next one must not go on from what the last one spent. */
    public clear(): void {
        this.byId.clear();
        this.write();
    }

    private read(): [string, Entry][] {
        try {
            const stored: unknown = JSON.parse(this.file.text ?? "[]");

            return Array.isArray(stored) ? stored.filter((entry) => isStored(entry)) : [];
        } catch {
            return [];
        }
    }

    private write(): void {
        for (const id of this.byId.keys()) {
            if (this.byId.size <= MAX_SESSIONS) {
                break;
            }

            this.byId.delete(id);
        }

        try {
            this.file.write(JSON.stringify([...this.byId]));
        } catch (error) {
            // Kept in memory: only a restart loses it.
            this.options.log(`agent cost estimates: not saved (${error instanceof Error ? error.name : "unknown"})`);
        }
    }
}

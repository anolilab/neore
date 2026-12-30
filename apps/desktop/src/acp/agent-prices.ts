/**
 * What the models of coding agents cost, as the gateway lists it (`GET /v1/agent-prices`): the makers' own prices. The list is
 * public, and nothing about the person, the agent or its use goes with the question. It is kept on this computer for a day, and the
 * kept one is used for as long as no newer one can be had.
 */
import { StateFile } from "../state-file";
import { isRecord } from "./child-updates";

/** US dollars per million tokens. A cache price that is absent is the input price. */
export interface ModelRates {
    cacheRead?: number;
    cacheWrite?: number;
    input: number;
    output: number;
}

export const PRICES_FILE = "agent-prices.json";

const FRESH_MS = 24 * 60 * 60 * 1000;
/** After a failed question: every turn of every session would ask again. */
const RETRY_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 10_000;
/** The list is about 25 KB. */
const MAX_CHARS = 2 * 1024 * 1024;

const rateOf = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);

/** The models of a list, or undefined for an answer that is no list. An entry without both prices is left out. */
const parse = (text: string): Map<string, ModelRates> | undefined => {
    const list: unknown = JSON.parse(text);

    if (!isRecord(list) || !Array.isArray(list.data)) {
        return undefined;
    }

    const models = new Map<string, ModelRates>();

    for (const entry of list.data as unknown[]) {
        if (!isRecord(entry) || typeof entry.id !== "string") {
            continue;
        }

        const input = rateOf(entry.input_per_million);
        const output = rateOf(entry.output_per_million);
        const cacheRead = rateOf(entry.cached_input_per_million);
        const cacheWrite = rateOf(entry.cache_write_per_million);

        if (input !== undefined && output !== undefined) {
            models.set(entry.id, { ...cacheRead !== undefined && { cacheRead }, ...cacheWrite !== undefined && { cacheWrite }, input, output });
        }
    }

    return models.size > 0 ? models : undefined;
};

export class AgentPrices {
    /** When the list held now was asked for; 0 for none. */
    private at = 0;

    private asking: Promise<void> | undefined;

    private readonly file: StateFile;

    private models = new Map<string, ModelRates>();

    private notBefore = 0;

    /** `gatewayUrl` is undefined in a build that names no gateway: no price is then known. */
    public constructor(
        private readonly options: { fetch?: typeof fetch; file: string; gatewayUrl: string | undefined; log: (message: string) => void; now?: () => number },
    ) {
        this.file = new StateFile(options.file);
        this.restore();
    }

    /** The rates of a model by the maker's name for it, asking for the list first when the kept one is old. */
    public async ratesOf(model: string): Promise<ModelRates | undefined> {
        const now = this.now();

        if (this.asking === undefined && now - this.at >= FRESH_MS && now >= this.notBefore) {
            this.asking = this.refresh();
        }

        // Also for a session that comes while another one's question is out: both are then priced from the same list.
        await this.asking;

        return this.models.get(model);
    }

    private async ask(): Promise<void> {
        const { fetch: ask = fetch, gatewayUrl, log } = this.options;

        this.notBefore = this.now() + RETRY_MS;

        if (gatewayUrl === undefined) {
            return;
        }

        try {
            const response = await ask(`${gatewayUrl}/v1/agent-prices`, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
            const text = response.ok ? await response.text() : "";
            const models = text !== "" && text.length <= MAX_CHARS ? parse(text) : undefined;

            if (models === undefined) {
                log(`agent prices: no list (${String(response.status)})`);

                return;
            }

            this.models = models;
            this.at = this.now();
            this.file.write(JSON.stringify({ at: this.at, list: JSON.parse(text) as unknown }));
        } catch (error) {
            log(`agent prices: not read (${error instanceof Error ? error.name : "unknown"})`);
        }
    }

    private now(): number {
        return (this.options.now ?? Date.now)();
    }

    private async refresh(): Promise<void> {
        await this.ask();
        this.asking = undefined;
    }

    private restore(): void {
        try {
            const stored: unknown = JSON.parse(this.file.text ?? "null");

            if (isRecord(stored) && typeof stored.at === "number") {
                this.models = parse(JSON.stringify(stored.list)) ?? this.models;
                this.at = Math.min(stored.at, this.now());
            }
        } catch {
            // Asked for again when a price is needed.
        }
    }
}

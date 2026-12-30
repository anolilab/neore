/**
 * The model catalog of Neore's own agent (`packages/device-core/model-catalog.json`, compiled into the host: `agent/catalog.rs`): the
 * context window and the price of the models the agent may be pointed at, a snapshot of the gateway's `GET /v1/models` (windows and
 * prices from models.dev). `pnpm --filter @neore/desktop catalog:snapshot` writes it on demand; nothing refreshes it by itself, and no test
 * compares it with the live endpoint (the prices behind it change daily). The entries keep the gateway's own field names, so a later
 * reader of the live list (S5) reads the same shape.
 *
 * The gateway lists only what our own chats run on. The agent may ask a maker itself, for a model we retired and the maker still
 * sells, so a snapshot keeps those too ({@link retiredModelsStillSold}).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { GatewayModel } from "@neore/ai/models";
import { RETIRED_MODELS } from "@neore/ai/models";

export const CATALOG_PATH = path.resolve(fileURLToPath(new URL("../../../../packages/device-core/model-catalog.json", import.meta.url)));

/** One entry of the list, as the gateway writes it (`GatewayModel`), with the fields the agent reads; a catalog entry always has a window. */
export type CatalogModel = Pick<GatewayModel, "id" | "modelApiId" | "name" | "provider"> &
    Required<Pick<GatewayModel, "context_window">> & {
        /** `cache_write_per_million`: what a token written to the provider's prompt cache costs, where the gateway lists it. */
        pricing?: NonNullable<GatewayModel["pricing"]> & { cache_write_per_million?: number };
    };

/** The smallest context window an entry may state (`agent/catalog.rs` holds the same rule): below it the entry is a typing mistake. */
const MIN_WINDOW = 1000;

export interface Catalog {
    /** `YYYY-MM-DD`: the day of the snapshot, which the key notice shows. */
    generatedAt: string;
    models: CatalogModel[];
    note?: string;
    schema: 1;
    /** True for the hand-written file that stands in until a snapshot is made: its prices are all unset. */
    seed?: true;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** A cache price of zero is a price: some providers charge nothing for a cached token. */
const isCachePrice = (value: unknown): value is number => value === 0 || positive(value);

const isWindow = (value: unknown): value is number => positive(value) && value >= MIN_WINDOW;

/** A price only when both halves are there: a half price, or a zero, is no price. */
const pricingOf = (value: unknown): CatalogModel["pricing"] => {
    if (!isRecord(value) || !positive(value.input_per_million) || !positive(value.output_per_million)) {
        return undefined;
    }

    return {
        ...(isCachePrice(value.cache_write_per_million) && { cache_write_per_million: value.cache_write_per_million }),
        ...(isCachePrice(value.cached_input_per_million) && { cached_input_per_million: value.cached_input_per_million }),
        input_per_million: value.input_per_million,
        output_per_million: value.output_per_million,
    };
};

const MAKER_LISTS_URL = "https://models.dev/api.json";

/** The maker's own list on models.dev, by the prefix of our ids. A reseller's list says nothing of what the maker sells. */
const MAKER_LISTS: Readonly<Record<string, string>> = {
    anthropic: "anthropic",
    cohere: "cohere",
    deepseek: "deepseek",
    google: "google",
    minimax: "minimax",
    mistralai: "mistral",
    moonshotai: "moonshotai",
    openai: "openai",
    qwen: "alibaba",
    stepfun: "stepfun",
    "x-ai": "xai",
    "z-ai": "zai",
};

/**
 * The retired models a maker still sells: those its own list on models.dev names. One it marks deprecated counts, since it answers
 * until the maker shuts it down and takes it off the list. A `:thinking` id is ours or OpenRouter's, so no maker lists it.
 */
export const retiredModelsStillSold = (makerLists: unknown): CatalogModel[] =>
    Object.entries(RETIRED_MODELS).flatMap(([id, { name }]) => {
        const [prefix = "", model = ""] = id.split("/", 2);
        const provider = MAKER_LISTS[prefix];
        const list = provider !== undefined && isRecord(makerLists) ? makerLists[provider] : undefined;
        const models = isRecord(list) && isRecord(list.models) ? list.models : {};
        // Anthropic writes its versions with dashes, and lists a dated id beside each.
        const sold = models[model] ?? models[model.replaceAll(".", "-")];

        if (provider === undefined || !isRecord(sold) || !isRecord(sold.limit) || !isWindow(sold.limit.context)) {
            return [];
        }

        const cost = isRecord(sold.cost) ? sold.cost : {};
        const pricing = pricingOf({
            cache_write_per_million: cost.cache_write,
            cached_input_per_million: cost.cache_read,
            input_per_million: cost.input,
            output_per_million: cost.output,
        });

        return [{ context_window: sold.limit.context, id, modelApiId: id, name, ...(pricing !== undefined && { pricing }), provider }];
    });

const byCodeUnit = (a: CatalogModel, b: CatalogModel): number => Number(a.id > b.id) - Number(a.id < b.id);

/**
 * The catalog a `GET /v1/models` answer makes: its enabled text models that state a context window, each with the fields the agent reads,
 * and the retired ones of `makerLists` ({@link retiredModelsStillSold}), sorted by id so a snapshot changes only where a list did.
 */
export const catalogFrom = (response: unknown, makerLists: unknown, now: Date): Catalog => {
    const listed = isRecord(response) ? response.data : undefined;

    if (!Array.isArray(listed)) {
        throw new TypeError("the answer has no `data` list: this is not a GET /v1/models response");
    }

    const seen = new Set<string>();
    const models: CatalogModel[] = [];

    for (const entry of listed as unknown[]) {
        if (!isRecord(entry) || typeof entry.id !== "string" || entry.id === "" || seen.has(entry.id)) {
            continue;
        }

        if ((entry.mode !== undefined && entry.mode !== "text") || entry.enabled === false || !isWindow(entry.context_window)) {
            continue;
        }

        // The gateway states both of these for every model it lists.
        if (typeof entry.modelApiId !== "string" || typeof entry.provider !== "string") {
            continue;
        }

        seen.add(entry.id);

        const pricing = pricingOf(entry.pricing);

        models.push({
            context_window: entry.context_window,
            id: entry.id,
            modelApiId: entry.modelApiId,
            ...(typeof entry.name === "string" && { name: entry.name }),
            ...(pricing !== undefined && { pricing }),
            provider: entry.provider,
        });
    }

    if (models.length === 0) {
        throw new Error("the answer lists no enabled text model with a context window; the catalog is left as it was");
    }

    return { generatedAt: now.toISOString().slice(0, 10), models: [...models, ...retiredModelsStillSold(makerLists)].toSorted(byCodeUnit), schema: 1 };
};

const DAY = /^\d{4}-\d{2}-\d{2}$/u;

const problemsOfModel = (model: unknown, seen: Set<string>, seed: boolean): string[] => {
    if (!isRecord(model) || typeof model.id !== "string" || model.id === "") {
        return ["a model has no id"];
    }

    const { id } = model;

    const problems: string[] = [];

    if (seen.has(id)) {
        problems.push(`${id}: listed twice`);
    }

    seen.add(id);

    if (!isWindow(model.context_window)) {
        problems.push(`${id}: context_window is not a window`);
    }

    const cachePrices = isRecord(model.pricing) ? [model.pricing.cached_input_per_million, model.pricing.cache_write_per_million] : [];

    if (model.pricing !== undefined && (pricingOf(model.pricing) === undefined || cachePrices.some((price) => price !== undefined && !isCachePrice(price)))) {
        problems.push(
            `${id}: pricing needs both input_per_million and output_per_million above zero (and cached_input_per_million and cache_write_per_million, when given, not below it), or no pricing at all`,
        );
    }

    if (seed && model.pricing !== undefined) {
        problems.push(`${id}: a seed sets no price`);
    }

    return problems;
};

/** What is wrong with a catalog (the file as checked in, or one just made); empty when it is as the agent reads it. */
export const problemsOf = (catalog: unknown): string[] => {
    if (!isRecord(catalog)) {
        return ["the catalog is not an object"];
    }

    const models: unknown[] = Array.isArray(catalog.models) ? (catalog.models as unknown[]) : [];
    const seen = new Set<string>();

    return [
        ...(catalog.schema === 1 ? [] : ["schema is not 1"]),
        ...(typeof catalog.generatedAt === "string" && DAY.test(catalog.generatedAt) ? [] : ["generatedAt is not a YYYY-MM-DD date"]),
        ...(models.length === 0 ? ["there are no models"] : []),
        ...models.flatMap((model) => problemsOfModel(model, seen, catalog.seed === true)),
    ];
};

export interface SnapshotOptions {
    /** `fetch`, for a test to stand in for the network. */
    fetchImpl?: typeof fetch;
    now?: Date;
    out?: string;
    /** The gateway's address; `GET <url>/v1/models?mode=text&enabled=true` is asked. */
    url: string;
}

/** Asks the gateway and models.dev, makes the catalog, checks it and writes it; nothing is written when the answer is not a usable list. */
export const snapshot = async (options: SnapshotOptions): Promise<Catalog> => {
    let base = options.url;

    while (base.endsWith("/")) {
        base = base.slice(0, -1);
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(`${base}/v1/models?mode=text&enabled=true`, { headers: { accept: "application/json" }, redirect: "error" });

    if (!response.ok) {
        throw new Error(`the gateway answered ${String(response.status)}`);
    }

    const makerLists = await fetchImpl(MAKER_LISTS_URL, { headers: { accept: "application/json" }, redirect: "error" });

    if (!makerLists.ok) {
        throw new Error(`models.dev answered ${String(makerLists.status)}`);
    }

    const catalog = catalogFrom(await response.json(), await makerLists.json(), options.now ?? new Date());
    const problems = problemsOf(catalog);

    if (problems.length > 0) {
        throw new Error(`the snapshot is not a usable catalog: ${problems.join("; ")}`);
    }

    const out = options.out ?? CATALOG_PATH;

    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(catalog, null, 2)}\n`);

    return catalog;
};

/** `catalog:snapshot [--url <gateway>]`: the address is the flag, else `NEORE_GATEWAY_URL`; there is no built-in one. */
export const snapshotCommand = async (argv: ReadonlyArray<string>, env: NodeJS.ProcessEnv, log: (line: string) => void): Promise<void> => {
    const at = argv.indexOf("--url");
    const url = at === -1 ? env.NEORE_GATEWAY_URL : argv[at + 1];

    if (url === undefined || url === "") {
        throw new Error("name the gateway: --url <address> or NEORE_GATEWAY_URL");
    }

    const catalog = await snapshot({ url });

    log(`${CATALOG_PATH}: ${String(catalog.models.length)} models, ${catalog.generatedAt}`);
};

/** The catalog as checked in. */
export const readCatalog = (file: string = CATALOG_PATH): unknown => JSON.parse(readFileSync(file, "utf8")) as unknown;

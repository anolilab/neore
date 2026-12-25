/**
 * What a registered server says about itself: whether it answers, its models with their context windows, how busy it is and how
 * well its prompt cache works. The model list comes from the OpenAI-compatible route every server has; the rest from each
 * server's own, all optional, so a server that names nothing more is still ready.
 */
import type { LocalModelFacts } from "@neore/ai/models";
import { localRefusalOf, parseLlamaCppProps, parseLmStudioModel, parseOllamaShow } from "@neore/ai/models";

import type { RequestOptions, ServerEndpoint } from "./client";
import { lanJson, lanText, rootOf, UnreachableError } from "./client";
import type { CacheHealth, ServerLoad } from "./metrics";
import { cacheOf, loadOf, readMetrics } from "./metrics";

export type ServerKind = "llama.cpp" | "LM Studio" | "Ollama" | "other" | "vLLM";

export interface ServerModel extends LocalModelFacts {
    id: string;
    /** In memory now, so its first token comes without a load. Unset when the server does not say. */
    loaded?: boolean;
}

/** `ready` answers and serves a chat model; `empty` answers and serves none; `refused` answers and wants another key. */
export type ServerState = "down" | "empty" | "error" | "ready" | "refused";

export interface ServerProbe {
    cache?: CacheHealth;
    checkedAt: number;
    /** What went wrong, for `down` and `error`. Never holds the key. */
    detail?: string;
    kind: ServerKind;
    latencyMs?: number;
    load?: ServerLoad;
    models: ServerModel[];
    state: ServerState;
}

const PROBE_TIMEOUT_MS = 5000;
/** Ollama is asked about each model on its own; beyond this many the rest are listed without their facts. */
const MAX_DETAILED_MODELS = 24;
const MAX_MODELS = 200;
/** Names of models that answer no chat. */
const EMBEDDING_MODEL = /embed|\bbge\b|rerank/iu;

interface ListedModel {
    id: string;
    maxModelLength?: number;
    ownedBy?: string;
}

const listedModels = (text: string): ListedModel[] | undefined => {
    let body: unknown;

    try {
        body = JSON.parse(text);
    } catch {
        return undefined;
    }

    const list = (body as { data?: unknown } | null)?.data;

    if (!Array.isArray(list)) {
        return undefined;
    }

    return (list as ({ id?: unknown; max_model_len?: unknown; owned_by?: unknown } | null)[])
        .flatMap((entry) =>
            typeof entry?.id === "string" && entry.id !== ""
                ? [
                      {
                          id: entry.id,
                          ...(typeof entry.max_model_len === "number" && { maxModelLength: entry.max_model_len }),
                          ...(typeof entry.owned_by === "string" && { ownedBy: entry.owned_by }),
                      },
                  ]
                : [],
        )
        .slice(0, MAX_MODELS);
};

/** Names loaded in Ollama now, from `/api/ps`; `undefined` when the server is not Ollama. */
const loadedInOllama = (body: unknown): Set<string> | undefined => {
    const models = (body as { models?: unknown } | null | undefined)?.models;

    return Array.isArray(models) ? new Set((models as { name?: unknown }[]).map(({ name }) => String(name))) : undefined;
};

/** Slots of llama.cpp: how many requests it takes at once, and how many it is answering. */
const slotsOf = (body: unknown): Pick<ServerLoad, "running" | "slots"> | undefined =>
    Array.isArray(body) && body.length > 0
        ? { running: (body as { is_processing?: unknown }[]).filter((slot) => slot.is_processing === true).length, slots: body.length }
        : undefined;

const kindOf = (listed: ReadonlyArray<ListedModel>, isOllama: boolean, isLlamaCpp: boolean, isLmStudio: boolean): ServerKind => {
    if (isOllama) {
        return "Ollama";
    }

    if (isLmStudio) {
        return "LM Studio";
    }

    if (isLlamaCpp) {
        return "llama.cpp";
    }

    return listed.some(({ ownedBy }) => ownedBy === "vllm") ? "vLLM" : "other";
};

const isLmStudioList = (body: unknown): boolean =>
    Array.isArray((body as { data?: unknown } | null | undefined)?.data) &&
    (body as { data: ({ type?: unknown } | null)[] }).data.some((model) => typeof model?.type === "string");

type Failed = Pick<ServerProbe, "detail" | "state">;

/** The model list, or why there is none. */
const askModels = async (endpoint: ServerEndpoint, options: RequestOptions & { timeoutMs: number }): Promise<Failed | { listed: ListedModel[] }> => {
    try {
        const { status, text } = await lanText(endpoint, `${endpoint.baseUrl}/models`, options);

        if (localRefusalOf(status, undefined) === "unauthorized") {
            return { state: "refused" };
        }

        const listed = status >= 200 && status < 300 ? listedModels(text) : undefined;

        return listed === undefined ? { detail: `it answered HTTP ${String(status)} and no model list`, state: "error" } : { listed };
    } catch (error) {
        if (error instanceof UnreachableError) {
            return { detail: error.code ?? "no connection", state: "down" };
        }

        // It took the connection and then said nothing in time, or broke off: up, and not usable.
        return { detail: "it did not finish its answer", state: "error" };
    }
};

const askMetrics = async (endpoint: ServerEndpoint, root: string, options: RequestOptions & { timeoutMs: number }): Promise<string> => {
    try {
        const { status, text } = await lanText(endpoint, `${root}/metrics`, options);

        return status === 200 ? text : "";
    } catch {
        return "";
    }
};

export const probeServer = async (endpoint: ServerEndpoint, now: () => number = Date.now): Promise<ServerProbe> => {
    const startedAt = now();
    const options = { timeoutMs: PROBE_TIMEOUT_MS };
    const answer = await askModels(endpoint, options);

    if ("state" in answer) {
        return { ...answer, checkedAt: now(), kind: "other", models: [] };
    }

    const { listed } = answer;
    const latencyMs = now() - startedAt;
    const root = rootOf(endpoint.baseUrl);
    const [running, lmStudio, props, slots, metricsText] = await Promise.all([
        lanJson(endpoint, `${root}/api/ps`, options),
        lanJson(endpoint, `${root}/api/v0/models`, options),
        lanJson(endpoint, `${root}/props`, options),
        lanJson(endpoint, `${root}/slots`, options),
        askMetrics(endpoint, root, options),
    ]);
    const loaded = loadedInOllama(running);
    const llamaCpp = parseLlamaCppProps(props);
    const chatModels = listed.filter(({ id }) => !EMBEDDING_MODEL.test(id));
    const factsOf = async ({ id, maxModelLength }: ListedModel, index: number): Promise<LocalModelFacts> => {
        if (loaded !== undefined) {
            return index < MAX_DETAILED_MODELS
                ? (parseOllamaShow(await lanJson(endpoint, `${root}/api/show`, { ...options, body: JSON.stringify({ model: id }), method: "POST" })) ?? {})
                : {};
        }

        return parseLmStudioModel(lmStudio, id) ?? llamaCpp ?? (maxModelLength === undefined ? {} : { contextWindow: maxModelLength });
    };
    const models = await Promise.all(
        chatModels.map(async (model, index): Promise<ServerModel> => {
            return { id: model.id, ...(await factsOf(model, index)), ...(loaded !== undefined && { loaded: loaded.has(model.id) }) };
        }),
    );
    const metrics = readMetrics(metricsText);
    const slotUse = slotsOf(slots);
    const load = loadOf(metrics) ?? (slotUse && { ...slotUse, waiting: 0 });
    const cache = cacheOf(metrics);

    return {
        ...(cache && { cache }),
        checkedAt: now(),
        kind: kindOf(listed, loaded !== undefined, llamaCpp !== undefined, isLmStudioList(lmStudio)),
        latencyMs,
        ...(load && { load: { ...load, ...(slotUse && { slots: slotUse.slots }) } }),
        models,
        state: models.length === 0 ? "empty" : "ready",
    };
};

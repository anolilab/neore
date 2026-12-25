/**
 * What a local model server says about a model: whether it reads images, and how much text it takes. The OpenAI-compatible
 * `/v1/models` names neither, so each server is asked on its own route. Pure parsers, shared by the browser (loopback servers)
 * and the desktop (servers on the network); the caller does the fetching. An answer in another shape reads as `undefined`.
 */

/** Unset fields are unknown, which is not the same as "no". */
export interface LocalModelFacts {
    /** Tokens the model takes in one request, as it is served now when the server says so. */
    contextWindow?: number;
    /** Whether the model reads images. */
    vision?: boolean;
}

/** The fields read below, of whichever server answered; each is checked where it is read. */
interface ServerAnswer {
    capabilities?: unknown;
    data?: unknown;
    default_generation_settings?: unknown;
    id?: unknown;
    loaded_context_length?: unknown;
    max_context_length?: unknown;
    modalities?: unknown;
    model_info?: unknown;
    n_ctx?: unknown;
    type?: unknown;
    vision?: unknown;
}

const asRecord = (value: unknown): ServerAnswer | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? (value as ServerAnswer) : undefined;

const tokenCount = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined);

const factsOf = (contextWindow: number | undefined, vision: boolean | undefined): LocalModelFacts => {
    return { ...(contextWindow !== undefined && { contextWindow }), ...(vision !== undefined && { vision }) };
};

/**
 * Ollama's `POST /api/show`. An older Ollama sends no `capabilities`: vision is unknown then. The context length is the model's
 * own maximum; what a loaded model is served with is in `/api/ps`.
 */
export const parseOllamaShow = (body: unknown): LocalModelFacts | undefined => {
    const record = asRecord(body);
    const info = asRecord(record?.model_info);

    if (!record || (!info && !Array.isArray(record.capabilities))) {
        return undefined;
    }

    const contextEntry = Object.entries(info ?? {}).find(([key]) => key.endsWith(".context_length"));

    return factsOf(tokenCount(contextEntry?.[1]), Array.isArray(record.capabilities) ? record.capabilities.includes("vision") : undefined);
};

/** LM Studio's `GET /api/v0/models`: every downloaded model, with its kind (`vlm` reads images) and context length. */
export const parseLmStudioModel = (body: unknown, modelId: string): LocalModelFacts | undefined => {
    const list = asRecord(body)?.data;
    const model = Array.isArray(list) ? list.map((entry) => asRecord(entry)).find((entry) => entry?.id === modelId) : undefined;

    // `/v1/models` of another server has the same outer shape: only LM Studio's own route names the kind.
    if (!model || typeof model.type !== "string") {
        return undefined;
    }

    return factsOf(tokenCount(model.loaded_context_length) ?? tokenCount(model.max_context_length), model.type === "vlm");
};

/** The answer of llama.cpp's `GET /props`: the one model it has loaded. A build from before images were served names no `modalities`. */
export const parseLlamaCppProps = (body: unknown): LocalModelFacts | undefined => {
    const record = asRecord(body);
    const settings = asRecord(record?.default_generation_settings);

    if (!record || !settings) {
        return undefined;
    }

    const vision = asRecord(record.modalities)?.vision;

    return factsOf(tokenCount(settings.n_ctx), typeof vision === "boolean" ? vision : undefined);
};

/** Why a local server refused or lost a request, where its own words say so. */
export type LocalRefusal = "context-overflow" | "model-missing" | "no-vision" | "tool-format" | "unauthorized" | "unsupported-field";

/** Matched in this order, on what Ollama, LM Studio, llama.cpp and vLLM answer. */
const REFUSAL_PATTERNS: ReadonlyArray<readonly [LocalRefusal, RegExp]> = [
    ["context-overflow", /context (?:length|size|window)|maximum context|exceeds? .*context|too many tokens|prompt is too long/iu],
    ["no-vision", /image input is not supported|not support (?:images?|multimodal|vision)|mmproj/iu],
    ["tool-format", /not support (?:function|tool)|(?:parse|parsing|invalid) .*(?:function|tool)[ _-]?call/iu],
    [
        "unsupported-field",
        /unknown (?:field|name|parameter)|unrecognized (?:field|parameter|request argument)|extra (?:fields|inputs) (?:are )?not permitted/iu,
    ],
];

/** The cause of a failed answer from its HTTP status and the server's message, or `undefined` when neither names one. */
export const localRefusalOf = (status: number, message: string | undefined): LocalRefusal | undefined => {
    if (status === 401 || status === 403) {
        return "unauthorized";
    }

    const named = REFUSAL_PATTERNS.find(([, pattern]) => pattern.test(message ?? ""))?.[0];

    if (named) {
        return named;
    }

    if (status === 413) {
        return "context-overflow";
    }

    return status === 404 ? "model-missing" : undefined;
};

/** Whether `served` holds `modelId`. Ollama lists `llama3.2` as `llama3.2:latest` and takes either name. */
export const servesModel = (served: ReadonlyArray<string>, modelId: string): boolean => {
    const names = new Set([modelId, modelId.endsWith(":latest") ? modelId.slice(0, -":latest".length) : `${modelId}:latest`]);

    return served.some((name) => names.has(name));
};

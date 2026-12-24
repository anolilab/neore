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

/**
 * Browser-side client for a model server on the user's own machine: the
 * OpenAI-compatible surface both Ollama and LM Studio serve under `/v1`, plus
 * Ollama's native API (`/api/tags`, `/api/pull`, `/api/delete`) for the model
 * manager.
 *
 * Every request goes from the browser straight to loopback — the CSP allows
 * exactly `http://localhost:*` and `http://127.0.0.1:*` in `connect-src` (see
 * `middleware/security-middleware.ts`) — and never through our servers.
 * Failures surface as the raw error; `local-errors.ts` turns them into advice.
 */
import type { LocalModelFacts } from "@neore/ai/models";
import { parseLlamaCppProps, parseLmStudioModel, parseOllamaShow, toLocalServerRoot } from "@neore/ai/models";

import { LocalHttpError } from "./local-errors";
import type { PullProgress } from "./ollama-pull";
import { createLineSplitter, parsePullProgress } from "./ollama-pull";
import type { LocalTokenCounts, LocalWait } from "./openai-sse";
import { createSseParser, parseChatCompletionChunk } from "./openai-sse";

/** Listing and probing should be instant on loopback; anything slower is not a running server. */
const PROBE_TIMEOUT_MS = 5000;

export type LocalChatPart = { image_url: { url: string }; type: "image_url" } | { text: string; type: "text" };

export interface LocalChatMessage {
    content: LocalChatPart[] | string;
    role: "assistant" | "system" | "user";
}

export interface LocalChatResult {
    content: string;
    finishReason?: string;
    reasoning: string;
    /** The model asked for a tool, which nothing here can run. */
    toolCall?: true;
    /** Absent when the server reports none. */
    usage?: LocalTokenCounts;
}

export interface OllamaModelInfo {
    family?: string;
    modifiedAt?: string;
    name: string;
    parameterSize?: string;
    quantization?: string;
    size: number;
}

const readErrorDetail = async (response: Response): Promise<string | undefined> => {
    try {
        const text = await response.text();

        try {
            const json = JSON.parse(text) as { error?: unknown };
            const error = typeof json.error === "string" ? json.error : (json.error as { message?: unknown } | undefined)?.message;

            return typeof error === "string" ? error.slice(0, 300) : undefined;
        } catch {
            return text.trim().slice(0, 300) || undefined;
        }
    } catch {
        return undefined;
    }
};

/** Throws {@link LocalHttpError} for a non-2xx answer, having consumed its body. */
const assertLocalOk = async (response: Response): Promise<Response> => {
    if (!response.ok) {
        throw new LocalHttpError(response.status, await readErrorDetail(response));
    }

    return response;
};

const getJson = async (url: string, fetchImpl: typeof fetch): Promise<unknown> => {
    const response = await assertLocalOk(await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }));

    return await response.json();
};

/** `GET {baseUrl}/models` → model ids, sorted. Both servers answer `{ data: [{ id }] }`. */
export const listLocalModels = async (baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<string[]> => {
    const body = (await getJson(`${baseUrl}/models`, fetchImpl)) as { data?: { id?: unknown }[] } | null;
    const ids = (body?.data ?? []).map((entry) => entry.id).filter((id): id is string => typeof id === "string" && id.length > 0);

    return [...new Set(ids)].toSorted((a, b) => a.localeCompare(b));
};

/**
 * Ollama's version when the endpoint is Ollama; `undefined` when something
 * ELSE answered (LM Studio has no `/api/version`). A network failure rejects,
 * so the caller can diagnose it instead of mistaking it for "not Ollama".
 */
export const detectOllama = async (baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<string | undefined> => {
    try {
        const body = (await getJson(`${toLocalServerRoot(baseUrl)}/api/version`, fetchImpl)) as { version?: unknown } | null;

        return typeof body?.version === "string" ? body.version : undefined;
    } catch (error) {
        if (error instanceof LocalHttpError || error instanceof SyntaxError) {
            return undefined;
        }

        throw error;
    }
};

/**
 * What the server says about `model`, asked on the routes of all three servers at once: whichever knows the model answers.
 * Never rejects; a server that names nothing leaves every fact unknown.
 */
export const readLocalModelFacts = async (baseUrl: string, model: string, fetchImpl: typeof fetch = fetch): Promise<LocalModelFacts> => {
    const root = toLocalServerRoot(baseUrl);
    const showModel = async (): Promise<unknown> => {
        const response = await assertLocalOk(
            await fetchImpl(`${root}/api/show`, {
                body: JSON.stringify({ model }),
                headers: { "content-type": "application/json" },
                method: "POST",
                signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            }),
        );

        return await response.json();
    };
    const answers = await Promise.all([
        showModel()
            .then(parseOllamaShow)
            .catch(() => undefined),
        getJson(`${root}/api/v0/models`, fetchImpl)
            .then((body) => parseLmStudioModel(body, model))
            .catch(() => undefined),
        getJson(`${root}/props`, fetchImpl)
            .then(parseLlamaCppProps)
            .catch(() => undefined),
    ]);

    return answers.find((facts) => facts !== undefined) ?? {};
};

/** `GET /api/tags` body → installed models, largest first. */
export const parseOllamaTags = (body: unknown): OllamaModelInfo[] => {
    const models = (body as { models?: unknown } | null)?.models;

    if (!Array.isArray(models)) {
        return [];
    }

    const out: OllamaModelInfo[] = [];

    for (const entry of models) {
        if (!entry || typeof entry !== "object") {
            continue;
        }

        const item = entry as {
            details?: { family?: unknown; parameter_size?: unknown; quantization_level?: unknown };
            model?: unknown;
            modified_at?: unknown;
            name?: unknown;
            size?: unknown;
        };
        const name = [item.name, item.model].find((value): value is string => typeof value === "string" && value.length > 0);

        if (!name) {
            continue;
        }

        const string = (value: unknown) => (typeof value === "string" && value ? value : undefined);

        out.push({
            family: string(item.details?.family),
            modifiedAt: string(item.modified_at),
            name,
            parameterSize: string(item.details?.parameter_size),
            quantization: string(item.details?.quantization_level),
            size: typeof item.size === "number" ? item.size : 0,
        });
    }

    return out.toSorted((a, b) => b.size - a.size || a.name.localeCompare(b.name));
};

export const listOllamaModels = async (baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<OllamaModelInfo[]> =>
    parseOllamaTags(await getJson(`${toLocalServerRoot(baseUrl)}/api/tags`, fetchImpl));

/**
 * `POST /api/pull`, streaming progress to `onProgress`. Resolves on
 * `success`, rejects on an `{ error }` line or a stream that ends without one.
 * No timeout: a multi-GB pull takes as long as it takes; `signal` cancels.
 */
export const pullOllamaModel = async (
    baseUrl: string,
    model: string,
    onProgress: (progress: PullProgress) => void,
    signal?: AbortSignal,
    fetchImpl: typeof fetch = fetch,
): Promise<void> => {
    const response = await assertLocalOk(
        await fetchImpl(`${toLocalServerRoot(baseUrl)}/api/pull`, {
            body: JSON.stringify({ model, stream: true }),
            headers: { "content-type": "application/json" },
            method: "POST",
            signal,
        }),
    );

    if (!response.body) {
        throw new Error("The local server sent no progress stream");
    }

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const splitter = createLineSplitter();
    let succeeded = false;

    const handle = (lines: string[]) => {
        for (const line of lines) {
            const progress = parsePullProgress(line);

            if (!progress) {
                continue;
            }

            if (progress.error) {
                throw new Error(progress.error);
            }

            succeeded ||= progress.done;
            onProgress(progress);
        }
    };

    try {
        for (;;) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            handle(splitter.feed(value));
        }

        handle(splitter.flush());
    } finally {
        // Also on an `{ error }` line: stop the server streaming into nothing.
        await reader.cancel().catch(() => undefined);
    }

    if (!succeeded) {
        throw new Error("The pull ended before it finished");
    }
};

export const deleteOllamaModel = async (baseUrl: string, model: string, fetchImpl: typeof fetch = fetch): Promise<void> => {
    const response = await assertLocalOk(
        await fetchImpl(`${toLocalServerRoot(baseUrl)}/api/delete`, {
            body: JSON.stringify({ model }),
            headers: { "content-type": "application/json" },
            method: "DELETE",
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS * 2),
        }),
    );

    await response.body?.cancel();
};

export interface StreamLocalChatOptions {
    baseUrl: string;
    fetchImpl?: typeof fetch;
    messages: LocalChatMessage[];
    model: string;
    onDelta: (delta: { content: string; reasoning: string }) => void;
    /** Called once the server has answered the request, before any token is read. */
    onOpen?: () => void;
    /** Called while the request waits for a server on the network, about every ten seconds, and with `undefined` as the wait ends. */
    onWait?: (wait: LocalWait | undefined) => void;
    signal?: AbortSignal;
}

/** A server that refuses the request because it does not know `stream_options`, the one optional field we send. */
const refusesStreamOptions = (error: unknown): boolean =>
    error instanceof LocalHttpError && (error.status === 400 || error.status === 422) && error.message.includes("stream_options");

/**
 * `POST {baseUrl}/chat/completions` with `stream: true`, feeding text to
 * `onDelta` as it arrives. No `tools` are sent — nothing on this path could
 * execute them, and the setup guide tells users so.
 *
 * On abort the promise rejects with the `AbortError`; the caller keeps the
 * text it already received through `onDelta`.
 */
export const streamLocalChat = async ({
    baseUrl,
    fetchImpl = fetch,
    messages,
    model,
    onDelta,
    onOpen,
    onWait,
    signal,
}: StreamLocalChatOptions): Promise<LocalChatResult> => {
    const request = async (body: Record<string, unknown>): Promise<Response> =>
        await assertLocalOk(
            await fetchImpl(`${baseUrl}/chat/completions`, {
                body: JSON.stringify(body),
                headers: { accept: "text/event-stream", "content-type": "application/json" },
                method: "POST",
                signal,
            }),
        );
    const required = { messages, model, stream: true };
    let response: Response;

    try {
        response = await request({ ...required, stream_options: { include_usage: true } });
    } catch (error) {
        if (!refusesStreamOptions(error)) {
            throw error;
        }

        // The request was refused before the model ran: ask again without the token counts.
        response = await request(required);
    }

    onOpen?.();

    if (!response.body) {
        throw new Error("The local server sent no stream");
    }

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const parser = createSseParser();
    const result: LocalChatResult = { content: "", reasoning: "" };
    let finished = false;

    const handle = (events: ReturnType<typeof parser.feed>) => {
        for (const event of events) {
            if (event.type === "done") {
                finished = true;

                continue;
            }

            const delta = parseChatCompletionChunk(event.data);

            if (delta.wait !== undefined) {
                onWait?.(delta.wait ?? undefined);
            }

            if (delta.content || delta.reasoning) {
                result.content += delta.content;
                result.reasoning += delta.reasoning;
                onDelta({ content: delta.content, reasoning: delta.reasoning });
            }

            if (delta.finishReason) {
                result.finishReason = delta.finishReason;
            }

            if (delta.toolCall) {
                result.toolCall = true;
            }

            // Sent once, after the last token (some servers repeat it as it grows): the latest is the total.
            if (delta.usage) {
                result.usage = delta.usage;
            }
        }
    };

    try {
        while (!finished) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            handle(parser.feed(value));
        }

        handle(parser.flush());
    } finally {
        // Stop reading on `[DONE]` or an error; do not leave the connection open.
        await reader.cancel().catch(() => undefined);
    }

    return result;
};

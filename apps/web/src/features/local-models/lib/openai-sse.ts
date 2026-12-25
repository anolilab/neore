/**
 * Streaming parser for OpenAI-compatible `/v1/chat/completions` SSE, as Ollama
 * and LM Studio emit it.
 *
 * Kept separate from the fetch so it can be fed arbitrary chunk boundaries in
 * tests: the network splits wherever it likes — mid-line, mid-`\r\n`, mid
 * UTF-8 sequence (the caller's `TextDecoder` with `stream: true` handles that
 * last one).
 */

export interface ChatCompletionDelta {
    content: string;
    finishReason?: string;
    /** Thinking text: Ollama sends `delta.reasoning`, LM Studio `delta.reasoning_content`. */
    reasoning: string;
    /** The model asked for a tool. This path offers none, so nothing answers it. */
    toolCall?: true;
    usage?: LocalTokenCounts;
    /** The request has not reached the model yet, and why; `null` once it has. */
    wait?: LocalWait | null;
}

/** What a request to a server on the network waits for: its place in the line, from 1, or a server that is down, by its name. */
export type LocalWait = { position: number } | { serverDown: string };

/** The token counts a server reported for one reply. Every count is optional: servers differ in what they send. */
export interface LocalTokenCounts {
    /** Prompt tokens the server answered from its cache. */
    cachedInputTokens?: number;
    completionTokens?: number;
    promptTokens?: number;
    reasoningTokens?: number;
}

export type SseEvent = { data: string; type: "data" } | { type: "done" };

const LINE_BREAK_RE = /\r\n|\r|\n/;

/**
 * Incremental SSE line reader. `feed` returns the events completed by this
 * chunk; `flush` returns whatever a final unterminated line held.
 *
 * Only `data:` fields matter here — comments (`:`), `event:`, `id:` and
 * `retry:` are ignored. Multi-line `data:` fields of one event are joined with
 * `\n` per the SSE spec; a blank line dispatches.
 */
export const createSseParser = () => {
    let buffer = "";
    let dataLines: string[] = [];

    const dispatch = (out: SseEvent[]) => {
        if (dataLines.length === 0) {
            return;
        }

        const data = dataLines.join("\n");

        dataLines = [];
        out.push(data.trim() === "[DONE]" ? { type: "done" } : { data, type: "data" });
    };

    const consumeLine = (line: string, out: SseEvent[]) => {
        if (line === "") {
            dispatch(out);

            return;
        }

        if (line.startsWith("data:")) {
            // One optional space after the colon belongs to the syntax, not the value.
            dataLines.push(line.slice(line.startsWith("data: ") ? 6 : 5));
        }
    };

    return {
        flush: (): SseEvent[] => {
            const out: SseEvent[] = [];

            if (buffer) {
                consumeLine(buffer, out);
                buffer = "";
            }

            dispatch(out);

            return out;
        },
        feed: (chunk: string): SseEvent[] => {
            const out: SseEvent[] = [];

            buffer += chunk;

            // A trailing `\r` may be the first half of `\r\n`; wait for the next chunk.
            let match = LINE_BREAK_RE.exec(buffer);

            while (match && !(match[0] === "\r" && match.index === buffer.length - 1)) {
                consumeLine(buffer.slice(0, match.index), out);
                buffer = buffer.slice(match.index + match[0].length);
                match = LINE_BREAK_RE.exec(buffer);
            }

            return out;
        },
    };
};

/** An error object some servers send mid-stream instead of a chunk. */
export class LocalStreamError extends Error {
    /** The cause as the Neore app on this computer names it, for a server on the network. */
    public readonly refusal: string | undefined;

    public constructor(message: string, cause?: string) {
        super(message);
        this.refusal = cause;
        this.name = "LocalStreamError";
    }
}

const tokenCount = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/** Read an OpenAI-style `usage` object. `undefined` when it holds no count we know. */
export const parseTokenCounts = (usage: unknown): LocalTokenCounts | undefined => {
    if (!usage || typeof usage !== "object") {
        return undefined;
    }

    const record = usage as {
        completion_tokens?: unknown;
        completion_tokens_details?: { reasoning_tokens?: unknown } | null;
        prompt_tokens?: unknown;
        prompt_tokens_details?: { cached_tokens?: unknown } | null;
        reasoning_tokens?: unknown;
    };
    const counts: LocalTokenCounts = {
        cachedInputTokens: tokenCount(record.prompt_tokens_details?.cached_tokens),
        completionTokens: tokenCount(record.completion_tokens),
        promptTokens: tokenCount(record.prompt_tokens),
        reasoningTokens: tokenCount(record.completion_tokens_details?.reasoning_tokens) ?? tokenCount(record.reasoning_tokens),
    };
    const known = Object.entries(counts).filter(([, value]) => value !== undefined);

    return known.length > 0 ? (Object.fromEntries(known) as LocalTokenCounts) : undefined;
};

const readWait = ({ over, position, serverDown }: { over?: unknown; position?: unknown; serverDown?: unknown }): LocalWait | null | undefined => {
    if (over === true) {
        return null;
    }

    if (typeof serverDown === "string") {
        return { serverDown };
    }

    return typeof position === "number" ? { position } : undefined;
};

/**
 * Read one `chat.completion.chunk`. Unknown shapes yield an empty delta
 * rather than throwing — a server adding fields must not break the stream —
 * but an `{ error }` payload throws, since the text that follows is nothing.
 */
export const parseChatCompletionChunk = (data: string): ChatCompletionDelta => {
    let json: unknown;

    try {
        json = JSON.parse(data);
    } catch {
        return { content: "", reasoning: "" };
    }

    if (!json || typeof json !== "object") {
        return { content: "", reasoning: "" };
    }

    const record = json as {
        choices?: { delta?: Record<string, unknown>; finish_reason?: unknown }[];
        error?: unknown;
        neoreWait?: { over?: unknown; position?: unknown; serverDown?: unknown };
        usage?: unknown;
    };

    if (record.error) {
        const { cause, message } =
            typeof record.error === "string" ? { cause: undefined, message: record.error } : (record.error as { cause?: unknown; message?: unknown });

        throw new LocalStreamError(
            typeof message === "string" && message ? message : "The local model reported an error",
            typeof cause === "string" ? cause : undefined,
        );
    }

    if (record.neoreWait) {
        return { content: "", reasoning: "", wait: readWait(record.neoreWait) };
    }

    const choice = record.choices?.[0];
    const delta = choice?.delta ?? {};
    const text = (value: unknown): string => (typeof value === "string" ? value : "");
    const result: ChatCompletionDelta = {
        content: text(delta.content),
        reasoning: text(delta.reasoning) || text(delta.reasoning_content),
    };

    if (typeof choice?.finish_reason === "string") {
        result.finishReason = choice.finish_reason;
    }

    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        result.toolCall = true;
    }

    const usage = parseTokenCounts(record.usage);

    if (usage) {
        result.usage = usage;
    }

    return result;
};

/**
 * Reads the token counts a server puts at the end of an answer, from the bytes passing through, without holding the answer back
 * or keeping its text. Covers the three APIs coding agents speak: Chat Completions, Responses and Messages.
 */
export interface TokenCounts {
    /** Of `promptTokens`, those the server read from its cache. */
    cachedTokens?: number;
    completionTokens?: number;
    /** The whole prompt, what was read from the cache and written to it included. */
    promptTokens?: number;
}

/** A line longer than this holds no usage: it is an image, or a whole answer sent as one line. The end of it is still read. */
const MAX_LINE = 256 * 1024;
const TAIL = 16 * 1024;

/** Between one `data:` line of a stream and the next; an answer that is not streamed has none, however it is laid out. */
const EVENT_START = /\n(?=data:)/u;

const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

interface UsageFields {
    cache_creation_input_tokens?: unknown;
    cache_read_input_tokens?: unknown;
    completion_tokens?: unknown;
    input_tokens?: unknown;
    input_tokens_details?: { cached_tokens?: unknown } | null;
    output_tokens?: unknown;
    prompt_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown } | null;
}

/** The counts one usage object states. The three APIs share names, so what a name means is only settled in {@link countsOf}. */
interface Stated {
    /** What a server that counts it inside the prompt read from the cache: both OpenAI shapes. */
    cachedInside?: number;
    /** Messages counts what it read from the cache and wrote to it beside `input_tokens`, not inside it. */
    cacheRead?: number;
    cacheWritten?: number;
    completion?: number;
    input?: number;
    prompt?: number;
}

const statedIn = (usage: UsageFields): Stated => {
    const stated: Stated = {
        cachedInside: count(usage.prompt_tokens_details?.cached_tokens) ?? count(usage.input_tokens_details?.cached_tokens),
        cacheRead: count(usage.cache_read_input_tokens),
        cacheWritten: count(usage.cache_creation_input_tokens),
        completion: count(usage.completion_tokens) ?? count(usage.output_tokens),
        input: count(usage.input_tokens),
        prompt: count(usage.prompt_tokens),
    };

    return Object.fromEntries(Object.entries(stated).filter(([, value]) => value !== undefined));
};

const hasPrompt = ({ cacheRead = 0, cacheWritten = 0, input = 0, prompt = 0 }: Stated): boolean => cacheRead + cacheWritten + input + prompt > 0;

/**
 * Messages states the prompt at the start of a stream and may state it again at its end: the later figure stands for the earlier one,
 * field by field. An end that states an empty prompt has only left it out.
 */
const merge = (earlier: Stated, later: Stated): Stated =>
    hasPrompt(earlier) && !hasPrompt(later) ? { ...earlier, ...(later.completion !== undefined && { completion: later.completion }) } : { ...earlier, ...later };

const countsOf = ({ cachedInside, cacheRead, cacheWritten = 0, completion, input, prompt }: Stated): TokenCounts => {
    const cachedTokens = cachedInside ?? cacheRead;
    // The Responses API names its whole prompt `input_tokens` too, and says what was cached in the details beside it.
    const whole = input === undefined || cachedInside !== undefined ? input : input + (cacheRead ?? 0) + cacheWritten;
    const promptTokens = prompt ?? whole;

    return {
        ...(cachedTokens !== undefined && { cachedTokens }),
        ...(completion !== undefined && { completionTokens: completion }),
        ...(promptTokens !== undefined && { promptTokens }),
    };
};

/** The object after the last `"usage":` in `text`, by its balanced braces. A usage object holds numbers and objects, no text with braces. */
const lastUsage = (text: string): Stated | undefined => {
    const start = text.lastIndexOf('"usage"');
    const open = start === -1 ? -1 : text.indexOf("{", start);

    // `"usage": null` in the chunks before the last: the next brace is another object's.
    if (open === -1 || text.slice(start + '"usage"'.length, open).trim() !== ":") {
        return undefined;
    }

    let depth = 0;

    for (let index = open; index < text.length; index += 1) {
        if (text[index] === "{") {
            depth += 1;
        } else if (text[index] === "}") {
            depth -= 1;

            if (depth === 0) {
                try {
                    return statedIn(JSON.parse(text.slice(open, index + 1)) as UsageFields);
                } catch {
                    return undefined;
                }
            }
        }
    }

    return undefined;
};

export interface UsageReader {
    counts: () => TokenCounts;
    push: (chunk: Buffer) => void;
}

export const createUsageReader = (): UsageReader => {
    let line = "";
    let stated: Stated = {};
    const decoder = new TextDecoder();

    const read = (text: string): void => {
        if (!text.includes('"usage"')) {
            return;
        }

        // One piece of a short stream can hold both its start and its end, each with a usage of its own.
        for (const event of text.split(EVENT_START)) {
            stated = merge(stated, lastUsage(event) ?? {});
        }
    };

    return {
        counts: () => {
            read(line);
            line = "";

            return countsOf(stated);
        },
        push: (chunk) => {
            line += decoder.decode(chunk, { stream: true });

            const end = line.lastIndexOf("\n");

            if (end !== -1) {
                read(line.slice(0, end));
                line = line.slice(end + 1);
            } else if (line.length > MAX_LINE) {
                line = line.slice(-TAIL);
            }
        },
    };
};

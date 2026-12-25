/**
 * Reads the token counts a server puts at the end of an answer, from the bytes passing through, without holding the answer back
 * or keeping its text. Covers the three APIs coding agents speak: Chat Completions, Responses and Messages.
 */
export interface TokenCounts {
    cachedTokens?: number;
    completionTokens?: number;
    promptTokens?: number;
}

/** A line longer than this holds no usage: it is an image, or a whole answer sent as one line. The end of it is still read. */
const MAX_LINE = 256 * 1024;
const TAIL = 16 * 1024;

const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

interface UsageFields {
    cache_read_input_tokens?: unknown;
    completion_tokens?: unknown;
    input_tokens?: unknown;
    input_tokens_details?: { cached_tokens?: unknown } | null;
    output_tokens?: unknown;
    prompt_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown } | null;
}

const readCounts = (usage: UsageFields): TokenCounts => {
    const cachedTokens =
        count(usage.prompt_tokens_details?.cached_tokens) ?? count(usage.input_tokens_details?.cached_tokens) ?? count(usage.cache_read_input_tokens);
    const completionTokens = count(usage.completion_tokens) ?? count(usage.output_tokens);
    const promptTokens = count(usage.prompt_tokens) ?? count(usage.input_tokens);

    return {
        ...(cachedTokens !== undefined && { cachedTokens }),
        ...(completionTokens !== undefined && { completionTokens }),
        ...(promptTokens !== undefined && { promptTokens }),
    };
};

/** The object after the last `"usage":` in `text`, by its balanced braces. A usage object holds numbers and objects, no text with braces. */
const lastUsage = (text: string): TokenCounts | undefined => {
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
                    return readCounts(JSON.parse(text.slice(open, index + 1)) as UsageFields);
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
    let counts: TokenCounts = {};
    const decoder = new TextDecoder();

    const read = (text: string): void => {
        if (text.includes('"usage"')) {
            // Messages sends the prompt's count at the start and the reply's at the end.
            counts = { ...counts, ...lastUsage(text) };
        }
    };

    return {
        counts: () => {
            read(line);
            line = "";

            return counts;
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

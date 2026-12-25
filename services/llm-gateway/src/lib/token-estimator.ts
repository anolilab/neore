/**
 * Token estimation and middle-out compression for context window management.
 *
 * Uses a character-based heuristic (chars / 4) since tiktoken is not
 * available in Cloudflare Workers. Accurate enough for pre-flight checks.
 */

/** A message with a role and string/mixed content. */
export interface EstimatorMessage {
    content: unknown;
    role: string;
}

/** Result of a token estimation call. */
export interface TokenEstimate {
    /** Estimated number of tokens in the prompt. */
    estimatedTokens: number;
    /** How many tokens over the limit (0 when within limit). */
    overflowBy: number;
    /** True when `estimatedTokens &lt;= contextWindow * threshold`. */
    withinLimit: boolean;
}

/** Result of middle-out compression. */
export interface CompressionResult {
    /** True when messages were actually removed. */
    compressed: boolean;
    /** Token estimate after compression. */
    compressedTokens: number;
    /** The compressed message list (ready to send to the provider). */
    messages: EstimatorMessage[];
    /** Token estimate before compression. */
    originalTokens: number;
}

// An image costs a model roughly a thousand tokens whatever its size, not the length of the base64 that carries it.
const IMAGE_CHARS = 4000;

/**
 * Calls `onText` with each string a message's content counts as (a string, a part's text, or a part's JSON as a
 * fallback) and `onImage` for each image part. Handles string content, arrays of parts, or unknown objects
 * (JSON-serialised as a fallback).
 */
const walkContent = (content: unknown, onText: (text: string) => void, onImage: () => void): void => {
    if (typeof content === "string") {
        onText(content);

        return;
    }

    if (Array.isArray(content)) {
        for (const part of content) {
            if (typeof part === "object" && part !== null) {
                const { text, type } = part as { text?: unknown; type?: unknown };

                if (type === "image" || type === "image_url") {
                    onImage();

                    continue;
                }

                onText(text && typeof text === "string" ? text : JSON.stringify(part));
            } else {
                onText(String(part));
            }
        }

        return;
    }

    if (content === null || content === undefined) return;

    onText(JSON.stringify(content));
};

/** Count characters in any message content. */
const countContentChars = (content: unknown): number => {
    let total = 0;

    walkContent(
        content,
        (text) => {
            total += text.length;
        },
        () => {
            total += IMAGE_CHARS;
        },
    );

    return total;
};

/** Tokens reserved for one image: above the ~1,000 the estimate above counts, since providers differ and high-detail images cost more. */
const RESERVED_IMAGE_TOKENS = 2000;

/** Characters per token assumed for ASCII text when reserving: code, JSON and digits tokenize at 2 to 3, prose at about 4. */
const RESERVED_ASCII_CHARS_PER_TOKEN = 2;

/**
 * Tokens to reserve for a text. A non-ASCII character is charged one token per UTF-8 byte, which no tokenizer
 * exceeds. ASCII is charged one token per two characters: not a ceiling (random-looking strings such as base64
 * tokenize at about 1.3 characters a token), so the budget can still be passed by what such a prompt costs above
 * its reserve.
 */
const reservedTextTokens = (text: string): number => {
    let ascii = 0;
    let bytes = 0;

    for (const character of text) {
        const code = character.codePointAt(0) ?? 0;

        if (code < 128) {
            ascii += 1;
        } else if (code < 2048) {
            bytes += 2;
        } else {
            // UTF-8 is 3 bytes up to U+FFFF and 4 above it.
            bytes += code < 65_536 ? 3 : 4;
        }
    }

    return Math.ceil(ascii / RESERVED_ASCII_CHARS_PER_TOKEN) + bytes;
};

/**
 * Input tokens to reserve against a budget for a call: conservative per character class (`reservedTextTokens`), the
 * tool definitions included, an image at `RESERVED_IMAGE_TOKENS`, plus the per-message overhead of
 * `estimateMessageTokens`. Higher than `estimateMessageTokens` on purpose: that one is a pre-flight guess for the
 * context window, this one decides how much of a budget a call may hold while it runs.
 */
export const estimateInputTokensUpperBound = (messages: EstimatorMessage[], tools?: unknown): number => {
    let total = tools === undefined ? 0 : reservedTextTokens(JSON.stringify(tools));

    for (const message of messages) {
        // +4 per message for role overhead
        total += 4;
        walkContent(
            message.content,
            (text) => {
                total += reservedTextTokens(text);
            },
            () => {
                total += RESERVED_IMAGE_TOKENS;
            },
        );
    }

    return total;
};

/**
 * Estimate tokens in a list of messages (plus optional system prompt).
 * Overhead: ~4 tokens per message for role/structure.
 */
export const estimateMessageTokens = (messages: EstimatorMessage[], system?: string): number => {
    const systemTokens = system ? Math.ceil(system.length / 4) + 4 : 0;
    let messageTokens = 0;

    for (const message of messages) {
        // +4 per message for role overhead
        messageTokens += Math.ceil(countContentChars(message.content) / 4) + 4;
    }

    return systemTokens + messageTokens;
};

/**
 * Pre-flight token estimation.
 * @param messages Conversation messages.
 * @param contextWindow Model's maximum context window (tokens).
 * @param system Optional system prompt text.
 * @param threshold Fraction of context window to treat as the soft limit (default 0.95).
 */
export const estimateTokens = (messages: EstimatorMessage[], contextWindow: number, system?: string, threshold = 0.95): TokenEstimate => {
    const estimatedTokens = estimateMessageTokens(messages, system);
    const limit = Math.floor(contextWindow * threshold);
    const isWithinLimit = estimatedTokens <= limit;
    const overflowBy = isWithinLimit ? 0 : estimatedTokens - limit;

    return { estimatedTokens, overflowBy, withinLimit: isWithinLimit };
};

/**
 * Middle-out compression algorithm (OpenRouter-style).
 *
 * Preserves:
 *   - The system message (if present, moved to a separate system field by callers)
 *   - The last `keepPairs` user/assistant pairs
 *
 * Removes the oldest non-system messages from the middle until the estimate
 * fits within `contextWindow * 0.90`.
 *
 * Injects a compression notice into the first retained message or as a new
 * system message if no messages remain after compression.
 * @param messages Full conversation history (no system message; pass separately).
 * @param contextWindow Target context window in tokens.
 * @param keepPairs Number of recent user/assistant pairs to keep (default 3).
 * @param system System prompt text (included in token estimation but not modified).
 */
export const applyMiddleOut = (messages: EstimatorMessage[], contextWindow: number, keepPairs = 3, system?: string): CompressionResult => {
    const originalTokens = estimateMessageTokens(messages, system);
    const target = Math.floor(contextWindow * 0.9);

    if (originalTokens <= target) {
        // No compression needed
        return { compressed: false, compressedTokens: originalTokens, messages, originalTokens };
    }

    // Identify the tail to always preserve (last `keepPairs * 2` non-system messages).
    // We work on the full list; system messages in the list are kept but don't count as pairs.
    const nonSystemIndices: number[] = [];

    for (const [i, message] of messages.entries()) {
        if (message!.role !== "system") {
            nonSystemIndices.push(i);
        }
    }

    // Indices of messages that must be preserved (tail pairs)
    const preservedTailCount = Math.min(keepPairs * 2, nonSystemIndices.length);
    const tailFrom = nonSystemIndices[nonSystemIndices.length - preservedTailCount] ?? messages.length;

    // A tool result is only valid after the assistant message that issued its call, so
    // a `tool` message travels with the message before it. Removing one alone leaves a
    // call with no result, or a result with no call, which providers reject.
    const groups: number[][] = [];

    for (const index of nonSystemIndices) {
        const last = groups.at(-1);

        if (last && messages[index]!.role === "tool") {
            last.push(index);
        } else {
            groups.push([index]);
        }
    }

    const removed = new Set<number>();

    // Middle candidates: groups wholly before the tail, oldest first
    for (const group of groups) {
        if (group.at(-1)! >= tailFrom) break;

        const current = messages.filter((_, i) => !removed.has(i));
        const estimate = estimateMessageTokens(current, system);

        if (estimate <= target) break;

        for (const index of group) {
            removed.add(index);
        }
    }

    const isCompressed = removed.size > 0;
    const resultMessages = messages.filter((_, i) => !removed.has(i));

    // Inject compression notice as a leading user message when messages were removed
    if (isCompressed) {
        const notice: EstimatorMessage = {
            content: "[Note: Earlier conversation history was truncated to fit context window]",
            role: "system",
        };

        resultMessages.unshift(notice);
    }

    const compressedTokens = estimateMessageTokens(resultMessages, system);

    return { compressed: isCompressed, compressedTokens, messages: resultMessages, originalTokens };
};

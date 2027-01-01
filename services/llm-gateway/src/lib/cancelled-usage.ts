/**
 * Token estimate for a stream the client cancelled before the provider sent its
 * usage ("Stop generating"). The provider already billed us for the prompt and
 * every token it streamed, so recording zeros would make a stopped reply free.
 *
 * This is a LOWER-bound estimate of tokens, used ONLY when no `finish` usage arrived — never
 * when real usage exists. It uses the same chars/4 heuristic as `token-estimator.ts`.
 * Output counts text, reasoning and the arguments of completed tool calls; tool results and
 * files in the prompt are left out, so the token counts stay below what the provider charged.
 *
 * The cache hit count is unknown here, so `cachedTokens` is 0 and every prompt token is
 * billed at the full input rate. A cancelled turn that hit the provider's prompt cache is
 * therefore billed above what the provider charged, by the gap between the input and
 * cache-read prices. That overcharge is accepted: the alternative is a stopped reply that is free.
 */
import type { LanguageModel } from "ai";
import { wrapLanguageModel } from "ai";

const toTokens = (chars: number): number => Math.ceil(chars / 4);

/** Characters of text in a prompt: string contents and the `text` of each part. */
export const countPromptTextChars = (messages: unknown, system?: string): number => {
    let total = system?.length ?? 0;

    if (!Array.isArray(messages)) {
        return total;
    }

    for (const message of messages as unknown[]) {
        if (message === null || typeof message !== "object") {
            continue;
        }

        const { content } = message as { content?: unknown };

        if (typeof content === "string") {
            total += content.length;
        } else if (Array.isArray(content)) {
            for (const part of content as ({ text?: unknown } | null)[]) {
                if (typeof part?.text === "string") {
                    total += part.text.length;
                }
            }
        }
    }

    return total;
};

export const estimateCancelledUsage = ({
    emittedChars,
    promptChars,
    reasoningChars,
}: {
    emittedChars: number;
    promptChars: number;
    reasoningChars: number;
}): { cachedTokens: 0; cacheWriteTokens: 0; completionTokens: number; promptTokens: number; reasoningTokens: number } => {
    return {
        cachedTokens: 0,
        cacheWriteTokens: 0,
        completionTokens: toTokens(emittedChars + reasoningChars),
        promptTokens: toTokens(promptChars),
        reasoningTokens: toTokens(reasoningChars),
    };
};

/** A streamed part, as far as a {@link StreamMeter} reads it. */
export interface StreamedPart {
    input?: unknown;
    text?: string;
    type: string;
}

export interface StreamMeter {
    /** The estimate for the prompt and everything noted so far. */
    estimate: () => ReturnType<typeof estimateCancelledUsage>;
    /** Counts what a stream has sent. Call it on every part. */
    note: (part: StreamedPart) => void;
}

/** Keeps what {@link estimateCancelledUsage} needs while a stream runs, in case it ends without usage. */
export const createStreamMeter = (messages: unknown, tools?: unknown): StreamMeter => {
    const promptChars = countPromptTextChars(messages, tools === undefined ? undefined : JSON.stringify(tools));
    let emittedChars = 0;
    let reasoningChars = 0;

    return {
        estimate: () => estimateCancelledUsage({ emittedChars, promptChars, reasoningChars }),
        note: (part) => {
            switch (part.type) {
                case "reasoning-delta": {
                    reasoningChars += part.text?.length ?? 0;
                    break;
                }

                case "text-delta": {
                    emittedChars += part.text?.length ?? 0;
                    break;
                }

                case "tool-call": {
                    emittedChars += JSON.stringify(part.input ?? {}).length;
                    break;
                }

                default: {
                    break;
                }
            }
        },
    };
};

/**
 * Tells whether the provider accepted a streamed call: `doStream` resolves on its response, and throws when the call is
 * refused (the SDK then waits and asks again). The stream's parts cannot say it: none arrives before the first output.
 */
export const watchAcceptance = (model: LanguageModel): { isAccepted: () => boolean; model: LanguageModel } => {
    let isAccepted = false;

    return {
        isAccepted: () => isAccepted,
        model: wrapLanguageModel({
            middleware: {
                wrapStream: async ({ doStream }) => {
                    const streamed = await doStream();

                    isAccepted = true;

                    return streamed;
                },
            },
            model: model as Exclude<LanguageModel, string>,
        }),
    };
};

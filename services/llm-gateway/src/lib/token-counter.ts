/**
 * Extract actual token counts from AI SDK v6 provider response metadata.
 *
 * AI SDK v6 uses LanguageModelUsage with:
 *   inputTokens, outputTokens, inputTokenDetails.cacheReadTokens, inputTokenDetails.cacheWriteTokens,
 *   outputTokenDetails.reasoningTokens
 */
import type { LanguageModelUsage } from "ai";

export interface TokenCounts {
    cachedTokens: number;
    cacheWriteTokens: number;
    completionTokens: number;
    promptTokens: number;
    reasoningTokens: number;
}

/** Whether the provider reported token counts at all (zero counts reported are usage; none reported is not). */
export const hasReportedUsage = (usage: Partial<LanguageModelUsage> | undefined): boolean =>
    usage !== undefined && (usage.inputTokens !== undefined || usage.outputTokens !== undefined);

/**
 * Extract token counts from AI SDK v6 usage metadata.
 */
export const extractTokenCounts = (usage: Partial<LanguageModelUsage> | undefined): TokenCounts => {
    if (!usage) {
        return { cachedTokens: 0, cacheWriteTokens: 0, completionTokens: 0, promptTokens: 0, reasoningTokens: 0 };
    }

    return {
        cachedTokens: usage.inputTokenDetails?.cacheReadTokens ?? 0,
        // Prompt tokens written to the cache; they are already counted in `promptTokens`.
        cacheWriteTokens: usage.inputTokenDetails?.cacheWriteTokens ?? 0,
        // Total output, reasoning included (providers set `total` = text + reasoning); `calculateCost` subtracts it.
        completionTokens: usage.outputTokens ?? 0,
        promptTokens: usage.inputTokens ?? 0,
        reasoningTokens: usage.outputTokenDetails?.reasoningTokens ?? 0,
    };
};

/**
 * A host reply's usage-limit stop, read back off the saved row (`providerMetadata.neore.usageLimit`, written by `buildHostReply`).
 * No imports: the UI message mapper reads it too.
 */
export const readUsageLimit = (providerMetadata: unknown): { resetAt?: number } | undefined => {
    const neore = (providerMetadata as { neore?: { runtime?: unknown; usageLimit?: unknown } } | undefined)?.neore;

    if (neore?.runtime !== "acp-host" || typeof neore.usageLimit !== "object" || neore.usageLimit === null) {
        return undefined;
    }

    const { resetAt } = neore.usageLimit as { resetAt?: unknown };

    return typeof resetAt === "number" && Number.isSafeInteger(resetAt) && resetAt > 0 ? { resetAt } : {};
};

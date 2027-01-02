/**
 * The check line a coding agent's reply carries at `providerMetadata.neore.hostCheck` (`reply-check.ts` works it out), as it is read. Apart from the
 * classifier, since the browser's bundle reaches this through the message modules.
 */
import { cutText } from "@neore/ai/utils/cut-text";

export type CheckResult = "failed" | "none" | "passed" | "unknown";

export interface HostCheck {
    /** The checks with this result, as short commands; empty for `none`. */
    labels: string[];
    result: CheckResult;
}

export const MAX_LABELS = 3;
export const MAX_LABEL_CHARACTERS = 80;

const RESULTS = new Set<unknown>(["failed", "none", "passed", "unknown"]);

/** The check line a reply row carries, or undefined. The column is opaque JSON, so the shape is checked on the way out too. */
export const readHostCheck = (providerMetadata: unknown): HostCheck | undefined => {
    const stored = (providerMetadata as { neore?: { hostCheck?: Partial<HostCheck> } } | null | undefined)?.neore?.hostCheck;

    if (!stored || !RESULTS.has(stored.result) || !Array.isArray(stored.labels) || stored.labels.some((label) => typeof label !== "string")) {
        return undefined;
    }

    return { labels: stored.labels.slice(0, MAX_LABELS).map((label) => cutText(label, MAX_LABEL_CHARACTERS)), result: stored.result as CheckResult };
};

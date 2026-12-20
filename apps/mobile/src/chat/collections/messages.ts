import type { ArchiveAllResult, FileResult } from "./actions";
import { skippedCounts } from "./actions";
import type { CollectionText } from "./text";
import { fill, refusalWords, skipWords } from "./text";

/**
 * What to tell the person once chats were filed in a collection or taken out of one, or nothing when all went as asked and the list
 * shows it (a removal that went through). A refusal says why; a stopped request says how to go on.
 */
export const describeFiled = (result: FileResult, total: number, isRemoval: boolean, text: CollectionText): string | undefined => {
    const [firstRefused] = result.refused;

    if (result.applied.length === 0) {
        if (result.isLimited) {
            return text.rateLimited;
        }

        return firstRefused === undefined ? text.saveFailed : refusalWords(text, firstRefused.code);
    }

    const parts: string[] = [];

    if (result.applied.length < total) {
        parts.push(fill(text.filedCount, { applied: result.applied.length, total }));

        if (firstRefused !== undefined) {
            parts.push(refusalWords(text, firstRefused.code));
        }

        if (result.isLimited) {
            parts.push(text.rateLimited);
        } else if (result.failed.length > 0) {
            parts.push(text.saveFailed);
        }
    } else if (!isRemoval) {
        parts.push(fill(text.filedCount, { applied: result.applied.length, total }));
    }

    return parts.length === 0 ? undefined : parts.join(" ");
};

/**
 * What "Archive all" did: how many were archived and how many left as they were, with why. A member that was already archived or gone
 * is not one the call left, so it is not counted.
 */
export const describeArchive = (result: ArchiveAllResult, text: CollectionText): string => {
    const counts = skippedCounts(result.skipped);
    let skipped = 0;

    for (const count of counts.values()) {
        skipped += count;
    }

    const summary = fill(text.archiveSummary, { archived: result.archived.length, skipped });
    const reasons = [...counts].flatMap(([code, count]) => {
        const words = skipWords(text, code);

        return words === undefined ? [] : [`${words}: ${String(count)}`];
    });

    return reasons.length === 0 ? summary : `${summary}\n${reasons.join(", ")}`;
};

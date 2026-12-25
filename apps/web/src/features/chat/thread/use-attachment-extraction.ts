import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { ExtractionReason } from "@neore/backend/extraction-reason";
import { RETRYABLE_EXTRACTION_REASONS } from "@neore/backend/extraction-reason";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

export type ExtractionStatus = "completed" | "failed" | "pending" | "processing" | "unsupported";

/** Why a document could not be read (`chatFiles.extractionReason`). */

/** Reasons a second attempt can fix: the reader was slow or away, the file is fine. */
export const isRetryableExtractionReason = (reason: ExtractionReason | undefined): boolean => reason !== undefined && RETRYABLE_EXTRACTION_REASONS.has(reason);

/** How often a pending extraction is re-read. The parse itself takes milliseconds; the scheduler hop dominates. */
const POLL_MS = 1000;

const SETTLED: ReadonlySet<ExtractionStatus | undefined> = new Set<ExtractionStatus>(["completed", "failed", "unsupported"]);

/** Whether extraction has nothing left to do. */
export const isExtractionSettled = (status: ExtractionStatus | undefined): boolean => SETTLED.has(status);

/**
 * Where an uploaded document's text extraction stands (`file.getChatFileExtraction`),
 * polled until it settles — so the chip can say "reading…" while a message
 * sent now would get the raw file instead of its text. A poll rather than a
 * live query: `chatFiles` is a `.global()` table written from a scheduled
 * action, and it is read for seconds at most.
 */
export const useAttachmentExtraction = (fileId: string | undefined, enabled: boolean): { reason?: ExtractionReason; status: ExtractionStatus } | undefined => {
    const crpc = useCRPC();
    const { data } = useQuery({
        ...crpc.file.getChatFileExtraction.queryOptions(enabled && fileId ? { fileId: fileId as Id<"chatFiles"> } : skipToken, { live: false }),
        // `null` (no grant, no file) is settled too: nothing will ever change.
        refetchInterval: (query) => (query.state.data === null || isExtractionSettled(query.state.data?.status) ? false : POLL_MS),
    });

    return data ?? undefined;
};

/**
 * Read a failed document again (`file.retryChatFileExtraction`), for a failure that was the reader's. The status query is polled only
 * until it settles, so it is read again here: the chip goes back to "reading" and polls on.
 */
export const useRetryExtraction = (fileId: string | undefined): { isPending: boolean; retry: () => void } => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { t } = useLingui();
    const { isPending, mutate } = useMutation({
        ...crpc.file.retryChatFileExtraction.mutationOptions(),
        // `false` is a file that is no longer ours to read again; a thrown error is a rate limit or a scheduler that refused.
        onError: () => showError(t`Could not try reading this document again. Try again in a moment.`),
        onSuccess: (scheduled) => {
            if (scheduled === false) {
                showError(t`This document can no longer be read again.`);
            }
        },
        onSettled: async () => {
            if (fileId) {
                await queryClient.invalidateQueries({ queryKey: crpc.file.getChatFileExtraction.queryKey({ fileId: fileId as Id<"chatFiles"> }) });
            }
        },
    });

    return { isPending, retry: () => fileId && mutate({ fileId: fileId as Id<"chatFiles"> }) };
};

export { type ExtractionReason } from "@neore/backend/extraction-reason";

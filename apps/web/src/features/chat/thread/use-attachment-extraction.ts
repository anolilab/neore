import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { ExtractionReason } from "@neore/backend/extraction-reason";
import { RETRYABLE_EXTRACTION_REASONS } from "@neore/backend/extraction-reason";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RefObject } from "react";
import { useEffect, useRef } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

export type ExtractionStatus = "completed" | "failed" | "pending" | "processing" | "unsupported";

/** Reasons a second attempt can fix: the reader was slow or away, the file is fine. */
export const isRetryableExtractionReason = (reason: ExtractionReason | undefined): boolean => reason !== undefined && RETRYABLE_EXTRACTION_REASONS.has(reason);

/** What the status query answers for a file: while a document job reads it, how far it is and whether it can be stopped. */
export interface AttachmentExtraction {
    cancellable?: boolean;
    /** `pagesTotal` is 0 until the job knows the document's length. */
    progress?: { pagesDone: number; pagesTotal: number };
    reason?: ExtractionReason;
    status: ExtractionStatus;
}

/** How often a pending extraction is re-read. The parser itself takes milliseconds; the scheduler hop dominates. */
const POLL_MS = 1000;

/** How often a document job's progress is re-read. A job reads for minutes, so a page count that is two seconds old is as good as a fresh one. */
const JOB_POLL_MS = 2000;

const SETTLED: ReadonlySet<ExtractionStatus | undefined> = new Set<ExtractionStatus>(["completed", "failed", "unsupported"]);

/** Whether extraction has nothing left to do. */
export const isExtractionSettled = (status: ExtractionStatus | undefined): boolean => SETTLED.has(status);

/**
 * When the status is read next, or `false` once nothing will change: a settled status (a stopped read included) and `null` (no grant, no
 * file). `cancellable` is set only while a document job reads the file, the one read that takes more than seconds.
 */
export const extractionPollDelay = (data: AttachmentExtraction | null | undefined): number | false => {
    if (data === null || isExtractionSettled(data?.status)) {
        return false;
    }

    return data?.cancellable ? JOB_POLL_MS : POLL_MS;
};

/**
 * Where an uploaded document's text extraction stands (`file.getChatFileExtraction`),
 * polled until it settles — so the chip can say "reading…" while a message
 * sent now would get the raw file instead of its text. A poll rather than a
 * live query: `chatFiles` is a `.global()` table written from a scheduled
 * action. The parser reads for seconds; a document job reads for minutes and is
 * polled more slowly (`JOB_POLL_MS`), and its page count comes with the same read.
 */
export const useAttachmentExtraction = (fileId: string | undefined, enabled: boolean): AttachmentExtraction | undefined => {
    const crpc = useCRPC();
    const { data } = useQuery({
        ...crpc.file.getChatFileExtraction.queryOptions(enabled && fileId ? { fileId: fileId as Id<"chatFiles"> } : skipToken, { live: false }),
        refetchInterval: (query) => extractionPollDelay(query.state.data),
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

/**
 * Stop a document job that is reading the file (`file.cancelChatFileExtraction`). The status query is read again afterwards, so the chip shows
 * the stopped wording at once instead of at the next poll. `false` means no job was running any more (it just finished): the read shows what is true.
 */
export const useStopExtraction = (fileId: string | undefined): { isError: boolean; isPending: boolean; stop: () => void } => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { t } = useLingui();
    const { isError, isPending, mutate } = useMutation({
        ...crpc.file.cancelChatFileExtraction.mutationOptions(),
        onError: () => showError(t`Could not stop reading this document. Try again in a moment.`),
        onSettled: async () => {
            if (fileId) {
                await queryClient.invalidateQueries({ queryKey: crpc.file.getChatFileExtraction.queryKey({ fileId: fileId as Id<"chatFiles"> }) });
            }
        },
    });

    return { isError, isPending, stop: () => fileId && mutate({ fileId: fileId as Id<"chatFiles"> }) };
};

/**
 * Keep keyboard focus on the chip after one of its own controls leaves: Stop goes with the reading, and "Try again" with the notice, so
 * focus would otherwise fall to the page. Once the pressed control's call has settled (and, for a Stop, the status says the reading has
 * ended: the answer can come before the status does), focus goes to "Try again" if there is one, else to the chip's Remove button. Only
 * when it did fall (nothing else holds it), so a person who moved on keeps their place. A stop that failed leaves its button, and focus, alone.
 */
export const useFocusAfterChipPress = ({
    isReadEnded,
    isRunning,
    stopFailed,
}: {
    isReadEnded: boolean;
    isRunning: boolean;
    stopFailed: boolean;
}): {
    markPressed: (control: "retry" | "stop") => void;
    removeButtonRef: RefObject<HTMLButtonElement | null>;
    retryButtonRef: RefObject<HTMLButtonElement | null>;
} => {
    const pressed = useRef<"retry" | "stop" | undefined>(undefined);
    const removeButtonRef = useRef<HTMLButtonElement | null>(null);
    const retryButtonRef = useRef<HTMLButtonElement | null>(null);

    useEffect(() => {
        if (!pressed.current || isRunning) {
            return;
        }

        if (pressed.current === "stop" && !stopFailed && !isReadEnded) {
            return;
        }

        const control = pressed.current;

        pressed.current = undefined;

        if (control === "stop" && stopFailed) {
            return;
        }

        if (!document.activeElement || document.activeElement === document.body) {
            (retryButtonRef.current ?? removeButtonRef.current)?.focus();
        }
    }, [isReadEnded, isRunning, stopFailed]);

    return {
        markPressed: (control) => {
            pressed.current = control;
        },
        removeButtonRef,
        retryButtonRef,
    };
};

export { type ExtractionReason } from "@neore/backend/extraction-reason";

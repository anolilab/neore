import { useLingui } from "@lingui/react/macro";
import type { ExtractionReason } from "@neore/backend/extraction-reason";
import { formatNumber } from "@neore/ui/utils/locale-format";
import type { FC } from "react";
import { useId } from "react";

import type { AttachmentExtraction } from "./use-attachment-extraction";
import { isRetryableExtractionReason } from "./use-attachment-extraction";

/** The wording of a failed reading, for the person; chosen here by reason, never taken from the backend. */
export const useExtractionReasonText = (): ((reason: ExtractionReason | undefined) => string) => {
    const { t } = useLingui();

    return (reason) => {
        switch (reason) {
            case "cancelled": {
                return t`Reading this document was stopped.`;
            }
            case "no_text": {
                return t`No text was found in this document.`;
            }
            case "scanned": {
                return t`This looks like a scan without a text layer, so it could not be read.`;
            }
            case "timeout": {
                return t`Reading this document took too long.`;
            }
            case "too_large": {
                return t`This document is too large to be read.`;
            }
            case "too_many_pages": {
                return t`This document has too many pages to be read. Split it into smaller files.`;
            }
            case "unavailable": {
                return t`The document reader is not available right now.`;
            }
            case "unreadable": {
                return t`This document could not be read. It may be damaged or protected.`;
            }
            case "unsupported": {
                return t`This file type is not supported, so its text could not be read.`;
            }
            default: {
                return t`This document could not be read.`;
            }
        }
    };
};

/**
 * Why an attachment's text could not be read, under its chip, with "Try again" when a second attempt can help. The message is
 * linked to the chip by `id` (`aria-describedby`), so a screen reader gives it with the file's name. Sending stays allowed.
 */
export const AttachmentExtractionNotice: FC<{
    id: string;
    isRetrying?: boolean;
    name: string;
    onRetry?: () => void;
    reason: ExtractionReason | undefined;
}> = ({ id, isRetrying, name, onRetry, reason }) => {
    const { t } = useLingui();
    const text = useExtractionReasonText()(reason);
    const canRetry = Boolean(onRetry) && isRetryableExtractionReason(reason);

    return (
        <div aria-live="polite" className="mt-1 flex max-w-md items-center gap-1.5 text-xs text-amber-800 dark:text-amber-300">
            <span id={id}>{text}</span>
            {canRetry && (
                <button
                    aria-label={t`Try again to read ${name}`}
                    className="rounded-sm font-medium underline underline-offset-2 hover:no-underline focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:outline-none disabled:opacity-60"
                    disabled={isRetrying}
                    onClick={onRetry}
                    type="button"
                >
                    {t`Try again`}
                </button>
            )}
        </div>
    );
};

export const useExtractionNoticeId = (): string => `extraction-notice-${useId()}`;

type ReadingProgress = NonNullable<AttachmentExtraction["progress"]>;

/** A job reports its progress only once it knows the document's length (`pagesTotal` 0 until then). */
const knownProgress = (progress: ReadingProgress | undefined): ReadingProgress | undefined => {
    if (!progress || !Number.isFinite(progress.pagesTotal) || progress.pagesTotal <= 0) {
        return undefined;
    }

    return { pagesDone: Math.min(Math.max(progress.pagesDone, 0), progress.pagesTotal), pagesTotal: progress.pagesTotal };
};

/**
 * What a screen reader hears while a document is read, in the page that is polite: the text changes only when the reading passes a tenth
 * of the document (the percentage is rounded down to ten), so it is announced a few times, never once per page. Without a known length it
 * is the plain "Reading…" it always was.
 */
export const AttachmentReadingAnnouncement: FC<{ name: string; progress?: ReadingProgress }> = ({ name, progress }) => {
    const { i18n, t } = useLingui();
    const known = knownProgress(progress);
    // Named, so the translators see `{attachmentName}` and `{percent}` rather than `{0}`.
    const attachmentName = name;
    const percent = known ? formatNumber(Math.floor((known.pagesDone * 10) / known.pagesTotal) / 10, i18n.locale, { style: "percent" }) : "";

    return (
        <span className="sr-only" role="status">
            {known ? t`Reading "${attachmentName}": ${percent} done` : t`Reading "${attachmentName}"…`}
        </span>
    );
};

/**
 * The visible line under a chip while a document job reads the file: how far it is, and "Stop" while the job can be stopped. The numbers
 * are not a live region (the announcement above is), so a page turning over is seen, not spoken. A read without a job, or before one knows
 * its length and can be stopped, shows nothing here.
 */
export const AttachmentReadingProgress: FC<{
    cancellable?: boolean;
    isStopping?: boolean;
    name: string;
    onStop?: () => void;
    progress?: ReadingProgress;
}> = ({ cancellable, isStopping, name, onStop, progress }) => {
    const { i18n, t } = useLingui();
    const known = knownProgress(progress);
    const canStop = Boolean(cancellable) && Boolean(onStop);

    if (!known && !canStop) {
        return null;
    }

    const attachmentName = name;
    const pagesDone = known ? formatNumber(known.pagesDone, i18n.locale) : "";
    const pagesTotal = known ? formatNumber(known.pagesTotal, i18n.locale) : "";

    return (
        <div className="text-muted-foreground mt-1 flex max-w-md items-center gap-1.5 text-xs">
            <span className="tabular-nums">{known ? t`Reading — page ${pagesDone} of ${pagesTotal}` : t`Reading…`}</span>
            {canStop && (
                <button
                    aria-label={t`Stop reading ${attachmentName}`}
                    className="focus-visible:ring-ring rounded-sm font-medium underline underline-offset-2 hover:no-underline focus-visible:ring-2 focus-visible:outline-none disabled:opacity-60"
                    disabled={isStopping}
                    onClick={onStop}
                    type="button"
                >
                    {t`Stop`}
                </button>
            )}
        </div>
    );
};

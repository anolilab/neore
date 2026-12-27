import { useLingui } from "@lingui/react/macro";
import type { ExtractionReason } from "@neore/backend/extraction-reason";
import type { FC } from "react";
import { useId } from "react";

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

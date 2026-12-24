"use client";

import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { X } from "lucide-react";
import type { FC } from "react";

import { isDocumentOpen, useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { quoteExcerpt } from "@/features/chat/core/utils/quote-selection";
import { scrollToMessage } from "@/features/chat/core/utils/scroll-to-message";
import type { FileQuoteSource } from "@/features/chat/files/file-quote";
import { BLOCKED_PDF_NOTICE_ID } from "@/features/chat/use-blocked-pdf-notice";
import { showWarning } from "@/lib/toast";

import type { HostQuote } from "./host-quotes";

// 44px on a touch screen (WCAG 2.5.5), the chip's own size on a pointer, as the cloud composer's quote chip.
const CHIP_BUTTON = "inline-flex shrink-0 items-center underline-offset-2 hover:underline pointer-coarse:min-h-11 pointer-coarse:min-w-11";

/** Where a file quote came from, as a name and line numbers: `src/a.ts:12-18`. */
const placeOf = ({ endLine, path, startLine }: FileQuoteSource): string => `${path}:${startLine === endLine ? startLine : `${startLine}-${endLine}`}`;

/**
 * The quotes in the coding-agent composer's draft, one chip each: an excerpt for the eye, the whole quote for a screen reader, a link
 * back to the message (or the file) it came from and a button that takes the quote out. Only the typed text is in the box, so the
 * chips are how a quote is seen and removed.
 */
const HostQuoteChips: FC<{ onRemove: (id: string) => void; quotes: ReadonlyArray<HostQuote> }> = ({ onRemove, quotes }) => {
    const { t } = useLingui();

    if (quotes.length === 0) {
        return null;
    }

    const showFile = ({ path, threadId }: FileQuoteSource, opener: HTMLElement) => {
        const state = useChatUIStore.getState();

        // Its editor may hold edits that are not saved yet, and nothing reports them: the panel does not replace it.
        if (isDocumentOpen(state)) {
            showWarning(t`Close the open document to view this file in the panel.`, { duration: Infinity, id: BLOCKED_PDF_NOTICE_ID });

            return;
        }

        state.openPreviewFile({ opener, rel: path, threadId });
    };

    return (
        <ul aria-label={t`Quotes in your message`} className="flex max-h-40 flex-col gap-1 overflow-auto">
            {quotes.map((quote) => {
                const { file } = quote;

                return (
                    // Lines of a file, or a selection from a prompt that quoted them, are the person's own files: analytics capture leaves them
                    // out, as it does the viewer.
                    <li
                        className={cn(
                            "bg-muted text-muted-foreground flex items-center gap-2 rounded-md border px-2 py-1 text-xs",
                            (file !== undefined || quote.fileText === true) && "ph-no-capture",
                        )}
                        key={quote.id}
                    >
                        <span className="sr-only">{file === undefined ? quote.text : `${placeOf(file)}\n${quote.text}`}</span>
                        {/* The excerpt is for the eye; a screen reader reads the whole quote instead. */}
                        {file !== undefined && (
                            <span aria-hidden="true" className="max-w-[45%] shrink-0 truncate font-mono">
                                {placeOf(file)}
                            </span>
                        )}
                        <span aria-hidden="true" className="min-w-0 flex-1 truncate">
                            {quoteExcerpt(quote.text)}
                        </span>
                        {file === undefined && quote.messageId !== "" && (
                            <button className={`text-primary underline ${CHIP_BUTTON}`} onClick={() => scrollToMessage(quote.messageId)} type="button">
                                {t`Go to reply`}
                            </button>
                        )}
                        {file !== undefined && (
                            <button className={`text-primary underline ${CHIP_BUTTON}`} onClick={(event) => showFile(file, event.currentTarget)} type="button">
                                {t`Show file`}
                            </button>
                        )}
                        <button
                            aria-label={t`Remove quote`}
                            className={`hover:text-foreground justify-center rounded p-1 ${CHIP_BUTTON}`}
                            onClick={() => onRemove(quote.id)}
                            type="button"
                        >
                            <X aria-hidden="true" className="size-3.5" />
                        </button>
                    </li>
                );
            })}
        </ul>
    );
};

export default HostQuoteChips;

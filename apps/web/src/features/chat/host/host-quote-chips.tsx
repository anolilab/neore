"use client";

import { useLingui } from "@lingui/react/macro";
import { pullRequestOfLines } from "@neore/client-runtime";
import cn from "@neore/ui/utils/cn";
import { XIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useId, useState } from "react";

import { isDocumentOpen, useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { quoteExcerpt } from "@/features/chat/core/utils/quote-selection";
import { scrollToMessage } from "@/features/chat/core/utils/scroll-to-message";
import type { FileQuoteSource } from "@/features/chat/files/file-quote";
import { isMaskedMessage } from "@/features/chat/files/file-quote";
import { BLOCKED_PDF_NOTICE_ID } from "@/features/chat/use-blocked-pdf-notice";
import { showWarning } from "@/lib/toast";

import type { HostQuote } from "./host-quotes";

// 44px on a touch screen (WCAG 2.5.5), the chip's own size on a pointer, as the cloud composer's quote chip.
const CHIP_BUTTON = "inline-flex shrink-0 items-center underline-offset-2 hover:underline pointer-coarse:min-h-11 pointer-coarse:min-w-11";

/** Where a file quote came from, as a name and line numbers: `src/a.ts:12-18`. */
const placeOf = ({ endLine, path, startLine }: FileQuoteSource): string => `${path}:${startLine === endLine ? startLine : `${startLine}-${endLine}`}`;

/** The name of a prompt the app wrote, which opens it: the prompt is then on screen, and what a screen reader reads, exactly as it is sent. */
const PromptName: FC<{ label: string; onEdit: (() => void) | undefined; text: string }> = ({ label, onEdit, text }) => {
    const { t } = useLingui();
    const [isShown, setIsShown] = useState(false);
    const textId = useId();

    return (
        <>
            <button
                aria-controls={textId}
                aria-expanded={isShown}
                className="text-foreground min-w-0 flex-1 truncate text-start font-medium underline-offset-2 hover:underline pointer-coarse:min-h-11"
                onClick={() => setIsShown(!isShown)}
                title={label}
                type="button"
            >
                {label}
            </button>
            {onEdit !== undefined && (
                <button aria-label={t`Edit as text: ${label}`} className={`text-primary underline ${CHIP_BUTTON}`} onClick={onEdit} type="button">
                    {t`Edit as text`}
                </button>
            )}
            {/* Last on the line that wraps, under the name and the buttons. */}
            <pre
                className="text-foreground order-last max-h-60 basis-full overflow-auto py-1 font-mono break-words whitespace-pre-wrap"
                hidden={!isShown}
                id={textId}
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll box without a focusable child is out of the keyboard's reach
                tabIndex={0}
            >
                {isShown && text}
            </pre>
        </>
    );
};

/**
 * The quotes in the coding-agent composer's draft, one chip each: an excerpt for the eye, the whole quote for a screen reader, a link
 * back to the message (or the file) it came from and a button that takes the quote out. Only the typed text is in the box, so the
 * chips are how a quote is seen and removed. A prompt the app wrote shows its name, and can be put into the box as text to read or change.
 */
const HostQuoteChips: FC<{ onEditPrompt: (quote: HostQuote) => void; onRemove: (id: string) => void; quotes: ReadonlyArray<HostQuote> }> = ({
    onEditPrompt,
    onRemove,
    quotes,
}) => {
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
        <ul
            aria-label={quotes.some((quote) => quote.prompt !== undefined) ? t`Added to your message` : t`Quotes in your message`}
            className="flex max-h-40 flex-col gap-1 overflow-auto"
        >
            {quotes.map((quote) => {
                const { file, page, prompt: label } = quote;

                return (
                    // Lines of a file, what a prompt of the app holds (lines of a diff, comments from the host), or a selection from a prompt that quoted a file, are the person's own files: analytics capture leaves them
                    // out, as it does the viewer.
                    <li
                        className={cn(
                            "bg-muted text-muted-foreground flex flex-wrap items-center gap-x-2 rounded-md border px-2 py-1 text-xs",
                            (file !== undefined || page !== undefined || quote.fileText === true || label !== undefined || isMaskedMessage(quote.text)) &&
                                "ph-no-capture",
                        )}
                        key={quote.id}
                    >
                        {label === undefined && <span className="sr-only">{file === undefined ? quote.text : `${placeOf(file)}\n${quote.text}`}</span>}
                        {page !== undefined && (
                            <span className="max-w-[45%] shrink-0 truncate font-medium" title={page.address}>
                                {t`From the page`}
                            </span>
                        )}
                        {/* The excerpt is for the eye; a screen reader reads the whole quote instead. */}
                        {file !== undefined && (
                            <span aria-hidden="true" className="max-w-[45%] shrink-0 truncate font-mono">
                                {placeOf(file)}
                            </span>
                        )}
                        {label === undefined ? (
                            <span aria-hidden="true" className="min-w-0 flex-1 truncate">
                                {quoteExcerpt(quote.text)}
                            </span>
                        ) : (
                            <PromptName
                                label={label}
                                // Lines of a pull request stay as they are, under the line that says whose they are.
                                onEdit={pullRequestOfLines(quote.text) === undefined ? () => onEditPrompt(quote) : undefined}
                                text={quote.text}
                            />
                        )}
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
                            aria-label={label === undefined ? t`Remove quote` : t`Remove ${label}`}
                            className={`hover:text-foreground justify-center rounded p-1 ${CHIP_BUTTON}`}
                            onClick={() => onRemove(quote.id)}
                            type="button"
                        >
                            <XIcon aria-hidden="true" className="size-3.5" />
                        </button>
                    </li>
                );
            })}
        </ul>
    );
};

export default HostQuoteChips;

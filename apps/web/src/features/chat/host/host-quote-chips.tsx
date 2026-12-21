"use client";

import { useLingui } from "@lingui/react/macro";
import { X } from "lucide-react";
import type { FC } from "react";

import { quoteExcerpt } from "@/features/chat/core/utils/quote-selection";
import { scrollToMessage } from "@/features/chat/core/utils/scroll-to-message";

import type { HostQuote } from "./host-quotes";

// 44px on a touch screen (WCAG 2.5.5), the chip's own size on a pointer, as the cloud composer's quote chip.
const CHIP_BUTTON = "inline-flex shrink-0 items-center underline-offset-2 hover:underline pointer-coarse:min-h-11 pointer-coarse:min-w-11";

/**
 * The quotes in the coding-agent composer's draft, one chip each: an excerpt for the eye, the whole quote for a screen reader, a link
 * back to the message it came from and a button that takes the quote out. Only the typed text is in the box, so the chips are how a
 * quote is seen and removed.
 */
const HostQuoteChips: FC<{ onRemove: (id: string) => void; quotes: ReadonlyArray<HostQuote> }> = ({ onRemove, quotes }) => {
    const { t } = useLingui();

    if (quotes.length === 0) {
        return null;
    }

    return (
        <ul aria-label={t`Quotes in your message`} className="flex max-h-40 flex-col gap-1 overflow-auto">
            {quotes.map((quote) => (
                <li className="bg-muted text-muted-foreground flex items-center gap-2 rounded-md border px-2 py-1 text-xs" key={quote.id}>
                    <span className="sr-only">{quote.text}</span>
                    {/* The excerpt is for the eye; a screen reader reads the whole quote instead. */}
                    <span aria-hidden="true" className="min-w-0 flex-1 truncate">
                        {quoteExcerpt(quote.text)}
                    </span>
                    {quote.messageId !== "" && (
                        <button className={`text-primary ${CHIP_BUTTON}`} onClick={() => scrollToMessage(quote.messageId)} type="button">
                            {t`Go to reply`}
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
            ))}
        </ul>
    );
};

export default HostQuoteChips;

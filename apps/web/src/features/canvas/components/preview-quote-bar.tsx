import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { QuotesIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useEffect, useRef } from "react";

import { formatQuote } from "@/features/chat/core/utils/quote-selection";
import { prefillComposer, useComposerTakesPrefill } from "@/features/chat/thread/composer-prefill";

import { guardHeldEnter } from "../lib/preview-reply";
import type { PreviewSelection } from "../lib/preview-selection";

/** A press this soon after the text appeared or changed was meant for something else: the page can time both. */
const SETTLE_MS = 500;
/** From this length on the bar says how much text there is, since one line may not show all of it. */
const LENGTH_SHOWN_FROM = 60;

/**
 * Under the preview page: the text the person selected in it, and the button that puts it into the chat's message as a quote. The text
 * comes from an untrusted page (`preview-selection.ts`), so it is shown as text only and moves on only with this button. The page cannot
 * press it, but it can make the bar appear under a pointer about to click, or swap the text late: a press right after a change is ignored.
 */
const PreviewQuoteBar: FC<{ onQuoted: () => void; selection: PreviewSelection; threadId: string | undefined }> = ({ onQuoted, selection, threadId }) => {
    const { i18n, t } = useLingui();
    const canQuote = useComposerTakesPrefill(threadId);
    const changedAtRef = useRef(Infinity);
    const { isTooLong, text } = selection;

    useEffect(() => {
        changedAtRef.current = performance.now();
    }, [isTooLong, text]);

    if (threadId === undefined || !canQuote) {
        return null;
    }

    const quote = () => {
        if (isTooLong || performance.now() - changedAtRef.current < SETTLE_MS) {
            return;
        }

        prefillComposer(threadId, formatQuote(text));
        // The composer has the focus now: a held Enter would go on there and send the draft.
        guardHeldEnter();
        onQuoted();
    };
    const count = i18n.number(text.length);

    return (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t px-3 py-1.5 text-xs">
            <div className="flex min-w-0 items-baseline gap-2" id="preview-quote-status" role="status">
                {isTooLong ? (
                    <p className="text-destructive">{t`This selection is too long to quote. Select less text.`}</p>
                ) : (
                    <p className="text-muted-foreground truncate" dir="auto">
                        {`“${text}”`}
                    </p>
                )}
                {text.length >= LENGTH_SHOWN_FROM && <span className="text-muted-foreground shrink-0 tabular-nums">{t`${count} characters`}</span>}
            </div>
            {/* aria-disabled, not disabled: the button stays in the tab order, and the status beside it says why it is off. */}
            <Button
                aria-describedby="preview-quote-status"
                aria-disabled={isTooLong}
                className="shrink-0 gap-1.5"
                onClick={quote}
                size="sm"
                type="button"
                variant="outline"
            >
                <QuotesIcon aria-hidden="true" className="size-3" />
                {t`Quote in message`}
            </Button>
        </div>
    );
};

export default PreviewQuoteBar;

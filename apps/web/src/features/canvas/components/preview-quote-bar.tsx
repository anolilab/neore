import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { QuoteIcon } from "lucide-react";
import type { FC } from "react";

import { formatQuote } from "@/features/chat/core/utils/quote-selection";
import { prefillComposer, useComposerTakesPrefill } from "@/features/chat/thread/composer-prefill";

import type { PreviewSelection } from "../lib/preview-selection";

/**
 * Under the preview page: the text the person selected in it, and the button that puts it into the chat's message as a quote. The text
 * comes from an untrusted page (`preview-selection.ts`), so it is shown as text only and moves on only with this button, which the page
 * can neither press nor cover.
 */
const PreviewQuoteBar: FC<{ onQuoted: () => void; selection: PreviewSelection; threadId: string | undefined }> = ({ onQuoted, selection, threadId }) => {
    const { t } = useLingui();
    const canQuote = useComposerTakesPrefill(threadId);

    if (threadId === undefined || !canQuote) {
        return null;
    }

    const quote = () => {
        if (selection.isTooLong) {
            return;
        }

        prefillComposer(threadId, formatQuote(selection.text));
        onQuoted();
    };

    return (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t px-3 py-1.5 text-xs">
            <p
                className={selection.isTooLong ? "text-destructive min-w-0" : "text-muted-foreground min-w-0 truncate"}
                dir="auto"
                id="preview-quote-status"
                role="status"
            >
                {selection.isTooLong ? t`This selection is too long to quote. Select less text.` : `“${selection.text}”`}
            </p>
            {/* aria-disabled, not disabled: the button stays in the tab order, and the status beside it says why it is off. */}
            <Button
                aria-describedby="preview-quote-status"
                aria-disabled={selection.isTooLong}
                className="shrink-0 gap-1.5"
                onClick={quote}
                size="sm"
                type="button"
                variant="outline"
            >
                <QuoteIcon aria-hidden="true" className="size-3" />
                {t`Quote in message`}
            </Button>
        </div>
    );
};

export default PreviewQuoteBar;

"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { QuoteIcon } from "lucide-react";
import type { FC } from "react";
import { useState } from "react";

import type { LineSelection } from "@/features/canvas/editors/selection-lines";
import { requestComposerRestore } from "@/features/chat/core/utils/composer-restore";

import type { FileQuoteSource } from "./file-quote";
import { cleanFileText, refuseFileQuote } from "./file-quote";
import { useFileQuoteMessages } from "./use-file-quote-messages";

/**
 * Under the text of a file: the lines selected, and the button that quotes them into the message to the agent. A selection past the cap
 * (`FILE_QUOTE_MAX_LINES`, `FILE_QUOTE_MAX_BYTES`) is refused where the person can read it, never cut to fit: the button stays in the
 * tab order and says so through its description instead of dropping out. The lines go to the composer of this thread only (`threadId`).
 */
const FileQuoteBar: FC<{ path: string; readAt: number; selection: LineSelection; threadId: string }> = ({ path, readAt, selection, threadId }) => {
    const { t } = useLingui();
    const messages = useFileQuoteMessages();
    // The lines that were quoted last, so the status says so until the selection moves.
    const [quoted, setQuoted] = useState<string | undefined>(undefined);
    const { endLine, startLine } = selection;
    const key = `${startLine}-${endLine}`;
    const source: FileQuoteSource = { endLine, path, startLine, threadId, viewedAt: readAt };
    const text = selection.text === undefined ? undefined : cleanFileText(selection.text);
    // Past the cap there is no text to check: a selection too long to read is too large.
    const refusal = text === undefined ? "too_large" : refuseFileQuote(source, text);
    const label = startLine === endLine ? t`Selected line ${startLine}` : t`Selected lines ${startLine}-${endLine}`;
    let status = label;

    if (refusal === "too_large") {
        status = messages.tooLarge;
    } else if (refusal === "invalid") {
        status = messages.invalid;
    } else if (quoted === key) {
        status = t`Quoted in composer`;
    }

    const quote = () => {
        if (refusal !== undefined || text === undefined) {
            return;
        }

        requestComposerRestore({ append: true, files: [], quote: { file: source, messageId: "", text }, text: "" });
        setQuoted(key);
    };

    return (
        <div className="flex items-center justify-between gap-2 border-t px-3 py-1.5 text-xs">
            <p className={refusal === undefined ? "text-muted-foreground min-w-0 truncate" : "text-destructive min-w-0"} id="file-quote-status" role="status">
                {status}
            </p>
            {/* aria-disabled, not disabled: a disabled button leaves the tab order, and the reason it is off is the status beside it. */}
            <Button
                aria-describedby="file-quote-status"
                aria-disabled={refusal !== undefined}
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

export default FileQuoteBar;

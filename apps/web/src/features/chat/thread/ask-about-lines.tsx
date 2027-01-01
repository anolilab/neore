import { useLingui } from "@lingui/react/macro";
import type { DiffLineRange } from "@neore/client-runtime";
import { describeRange, quoteDiffLines } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { ChatTextIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { createContext, use, useId, useRef } from "react";

import { FILE_QUOTE_MAX_BYTES, FILE_QUOTE_MAX_LINES } from "@/features/chat/files/file-quote";
import { useFileQuoteMessages } from "@/features/chat/files/use-file-quote-messages";
import { revealHidden } from "@/lib/reveal-hidden";

import { prefillComposer, useComposerTakesPrefill } from "./composer-prefill";

/** Lines on their way into the message box: what the agent reads, and the name of their chip. */
interface AskedLines {
    label: string;
    text: string;
}

/** Takes the lines a person asks about; absent where nobody can ask. */
export const AskAboutLinesContext = createContext<((lines: AskedLines) => void) | undefined>(undefined);

interface DialogAsk {
    ask: ((lines: AskedLines) => void) | undefined;
    /** Whether the dialog closes for lines that were asked about: the message box takes the focus then, not what opened the dialog. */
    isAsking: () => boolean;
    onOpenChangeComplete: (open: boolean) => void;
}

/**
 * Asking about lines from a dialog of diffs. The dialog closes first, and only then the lines go to the message box of `threadId`, which takes
 * the focus: an open dialog would keep it. Nothing is sent.
 */
export const useAskAboutLines = (threadId: string | undefined, close: () => void): DialogAsk => {
    const isTaken = useComposerTakesPrefill(threadId);
    const waiting = useRef<AskedLines | undefined>(undefined);
    // Until the dialog is open again: where its focus goes can be asked before or after the lines are handed over.
    const hasAsked = useRef(false);

    return {
        ask: isTaken
            ? (lines) => {
                  waiting.current = lines;
                  hasAsked.current = true;
                  close();
              }
            : undefined,
        isAsking: () => hasAsked.current,
        onOpenChangeComplete: (open) => {
            const lines = waiting.current;

            if (open) {
                hasAsked.current = false;
            }

            if (open || lines === undefined || threadId === undefined) {
                return;
            }

            waiting.current = undefined;
            prefillComposer(threadId, lines.text, lines.label);
        },
    };
};

/**
 * Puts the selected lines of a diff beside what is typed in the message box, for the person to ask about. A selection past the cap of a file
 * quote is refused whole, never cut, and the button says so before it is pressed: it stays in the tab order, with the reason as its description.
 */
const AskAboutLines: FC<{ path: string; range: DiffLineRange }> = ({ path, range }) => {
    const { t } = useLingui();
    const messages = useFileQuoteMessages();
    const reasonId = useId();
    const ask = use(AskAboutLinesContext);

    if (ask === undefined) {
        return null;
    }

    const isTooLarge = range.quoted.length > FILE_QUOTE_MAX_LINES || new TextEncoder().encode(range.quoted.join("\n")).length > FILE_QUOTE_MAX_BYTES;
    const lines = describeRange(range, t`removed`);

    return (
        <>
            <Button
                aria-describedby={isTooLarge ? reasonId : undefined}
                aria-disabled={isTooLarge}
                className="aria-disabled:opacity-50"
                onClick={() => {
                    if (!isTooLarge) {
                        ask({ label: `${revealHidden(path).text}:${lines}`, text: quoteDiffLines(path, range) });
                    }
                }}
                size="sm"
                type="button"
                variant="outline"
            >
                <ChatTextIcon aria-hidden="true" className="size-4" />
                {t`Ask about lines ${lines}`}
            </Button>
            {isTooLarge && (
                // Over the buttons: they can stand at the edge of what is in view.
                <p className="text-muted-foreground order-first basis-full text-xs" id={reasonId}>
                    {messages.tooLarge}
                </p>
            )}
        </>
    );
};

export default AskAboutLines;

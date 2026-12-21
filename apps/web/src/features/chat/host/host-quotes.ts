/**
 * The quotes in a coding-agent composer's draft. The composer is a plain text box, so a quote is kept beside it as a chip
 * and goes into the prompt as the same `>` lines the cloud composer's chip puts in its draft (`formatQuote`): the agent reads
 * a quote the same way in both. Nothing here sends; the composer composes the prompt from the chips and the typed text.
 */
import { cleanPromptText } from "@/features/chat/core/utils/prompt-queue";
import { formatQuote } from "@/features/chat/core/utils/quote-selection";

export interface HostQuote {
    /** Names the chip within the draft, so a send removes the chips it carried and no others. */
    id: string;
    /** The message the text was selected in, for the link back to it. */
    messageId: string;
    /** The quoted text, cleaned of hidden characters (`cleanPromptText`). */
    text: string;
}

/** The quotes as the prompt carries them: each as `>` lines with a blank line after it, in the order they were added. */
export const quotedBlock = (quotes: ReadonlyArray<Pick<HostQuote, "text">>): string => quotes.map((quote) => formatQuote(quote.text)).join("");

/** The prompt the person sends: the quotes, then what they typed (cleaned, as the box's text is). With no typed text it is the quotes alone. */
export const composeHostPrompt = (quotes: ReadonlyArray<Pick<HostQuote, "text">>, typed: string): string => `${quotedBlock(quotes)}${typed}`.trim();

export type AddedQuote =
    | { kind: "added"; quotes: HostQuote[] }
    /** The same text of the same message is already a chip. */
    | { kind: "duplicate" }
    /** Nothing is left of the selection once hidden characters are taken out. */
    | { kind: "empty" }
    /** The prompt with this quote would pass the send limit. The quote is refused whole: none of it is cut. */
    | { kind: "too_long" };

/**
 * `incoming` added to the draft's quotes, or why it is not. The limit is judged on the whole prompt as it would be sent, so a
 * quote that fits alone is still refused when the typed text and the other quotes leave no room for it.
 */
export const addHostQuote = (
    draft: { quotes: ReadonlyArray<HostQuote>; typed: string },
    incoming: { messageId: string; text: string },
    id: string,
    limit: number,
): AddedQuote => {
    const text = cleanPromptText(incoming.text);

    if (text === "") {
        return { kind: "empty" };
    }

    if (draft.quotes.some((quote) => quote.messageId === incoming.messageId && quote.text === text)) {
        return { kind: "duplicate" };
    }

    const quotes = [...draft.quotes, { id, messageId: incoming.messageId, text }];

    return composeHostPrompt(quotes, draft.typed).length > limit ? { kind: "too_long" } : { kind: "added", quotes };
};

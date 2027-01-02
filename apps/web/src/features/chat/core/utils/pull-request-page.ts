/**
 * Lines of a pull request in a message to a chat in the cloud. They stand in the text until the message is sent, so that they outlive a queue and a reload, and
 * leave it here: the server takes them as a page somebody attached (`backend/lunora/chat/lib/page-context.ts`), which is shown to the model as others' words
 * and has the chat's tools ask before they act.
 */
import type { PageContext } from "@neore/ai/gateway";
import { takePullRequestLines } from "@neore/client-runtime";

import { MAX_PAGE_CHARS } from "./page-budget";
import type { PageNote } from "./page-note";
import { pageContextOf } from "./page-note";

/** What the server asks of an address; for a quote whose own was edited away. */
const NO_ADDRESS = "https://unknown.invalid/";
/** What is asked when nothing but lines was sent: a message needs words. Not translated, since the model reads it. */
const NO_QUESTION = "Look at the attached lines.";

const pageOf = (address: string, text: string): PageContext => {
    return { text, title: "Lines of a change", url: address === "" ? NO_ADDRESS : address };
};

/**
 * The prompt of a send and the page that goes with it. `linesOf` says that the message held such lines when it was queued (`QueuedPrompt.linesOf`): with none
 * left to be found in it, all of it is sent as the page too.
 */
export const withPullRequestPage = (text: string, linesOf?: string): { pageContext?: PageContext; prompt: string } => {
    const taken = takePullRequestLines(text);

    if (taken !== undefined) {
        return { pageContext: pageOf(taken.address || (linesOf ?? ""), taken.quotes.join("\n\n")), prompt: taken.rest === "" ? NO_QUESTION : taken.rest };
    }

    return linesOf === undefined ? { prompt: text } : { pageContext: pageOf(linesOf, text), prompt: text };
};

/**
 * `withPullRequestPage`, and with it the page a draft's attachments bring (notes on places of a page). A message carries one page, so both are one
 * text: cut from neither, and the server refuses one that is too large, so `fitsPage` is asked where lines or notes are added.
 */
export const withPages = (text: string, linesOf: string | undefined, attached: PageContext | undefined): { pageContext?: PageContext; prompt: string } => {
    const sent = withPullRequestPage(text, linesOf);

    if (attached === undefined) {
        return sent;
    }

    const lines = sent.pageContext;

    return { ...sent, pageContext: lines === undefined ? attached : { ...lines, text: `${lines.text ?? ""}\n\n${attached.text ?? ""}` } };
};

/**
 * Whether the lines in a text and the notes the draft's attachments carry fit the one page a message can carry: `withPages` joins them, and the server
 * answers a page that is too large with a bare 400.
 */
export const fitsPage = (text: string, attachments: ReadonlyArray<{ pageNote?: PageNote }> | undefined): boolean => {
    const lines = takePullRequestLines(text)?.quotes.join("\n\n").length ?? 0;
    const notes = pageContextOf(attachments)?.text.length ?? 0;

    // Two line breaks join them.
    return lines + notes + (lines > 0 && notes > 0 ? 2 : 0) <= MAX_PAGE_CHARS;
};

/** Whether the lines in a text fit the one page a message can carry. */
export const fitsPullRequestPage = (text: string): boolean => fitsPage(text, undefined);

export { MAX_PAGE_CHARS } from "./page-budget";

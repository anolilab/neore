/**
 * Notes on places of a page, in a coding-agent composer's draft. Nothing on the way to such an agent carries a picture, so the pictures are
 * left out: what identifies each element goes in as a quote chip under a line that says whose the words are, and the person's words go in
 * the box.
 */
import { stripHiddenText } from "@neore/ai/utils";

import { pageNoteWords } from "@/features/chat/core/utils/page-note";
import type { PageNotesRequest } from "@/features/chat/core/utils/page-note-requests";

import type { HostQuote } from "./host-quotes";
import { addHostQuote, composeHostPrompt } from "./host-quotes";

/** The draft with the notes in it, or `undefined` when the prompt would then be too long to send. Nothing of a batch is cut. */
export const draftHostPageNotes = (
    draft: { quotes: ReadonlyArray<HostQuote>; text: string },
    notes: PageNotesRequest["notes"],
    limit: number,
    createId: () => string,
): { added: string; quotes: HostQuote[]; text: string } | undefined => {
    const first = Math.max(0, ...draft.quotes.map(({ page }) => page?.number ?? 0)) + 1;
    let quotes = [...draft.quotes];
    const lines: string[] = [];

    for (const [index, { note, page, spot }] of notes.entries()) {
        const number = first + index;
        const result = addHostQuote(
            { quotes, text: "" },
            {
                messageId: "",
                page: { address: page.address, number },
                text: `Note ${String(number)}: ${pageNoteWords({ number, page, spot })}`,
            },
            createId(),
            limit,
        );

        if (result.kind !== "added") {
            return undefined;
        }

        ({ quotes } = result);
        lines.push(`${String(number)}. ${stripHiddenText(note.trim()).text}`);
    }

    const added = lines.join("\n");
    const text = draft.text.trim() === "" ? added : `${draft.text.trimEnd()}\n\n${added}`;

    return composeHostPrompt(quotes, text).length > limit ? undefined : { added, quotes, text };
};

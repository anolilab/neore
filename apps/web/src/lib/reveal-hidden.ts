/**
 * The text a person approves must be text they can read: each character that draws nothing, or reorders its neighbours, written as
 * its code point. Hidden text is how a bad instruction passes a review.
 */
import { findHiddenText } from "@neore/ai/utils";

const hiddenName = (character: string): string => `⟨U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟩`;

export const revealHidden = (text: string): { count: number; text: string } => {
    const found = findHiddenText(text);
    let shown = "";
    let from = 0;

    for (const { index, length } of found) {
        shown += text.slice(from, index) + hiddenName(text.slice(index, index + length));
        from = index + length;
    }

    return { count: found.length, text: shown + text.slice(from) };
};

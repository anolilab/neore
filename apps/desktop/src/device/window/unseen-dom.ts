/**
 * Text an agent wrote, put in an element so that each character nobody would see is a visible, named mark in its place (`U+202E`),
 * made as an element of its own: a command that has the letters `U+202E` typed in it is plain text, and cannot pass for one.
 * Display only. The text that runs or is answered is never read back from here.
 */
import type { UnseenKind } from "@neore/ai/utils/unseen-text";
import { FOLDED_NOTE, markUnseen, unseenName } from "@neore/ai/utils/unseen-text";

/** The part of `document` this needs, so a test can stand one in. */
export interface MarkDocument {
    createElement: (tag: "span") => MarkElement;
    createTextNode: (text: string) => unknown;
}

export interface MarkElement {
    className: string;
    setAttribute: (name: string, value: string) => void;
    textContent: string | null;
}

/** The nodes for `text`: runs of plain text, and a `span.unseen` for each mark (`quiet` too when nothing about it is alarming). */
export const unseenNodes = (text: string, kind: UnseenKind, document_: MarkDocument = document): unknown[] =>
    markUnseen(text, { kind }).pieces.map((piece) => {
        if (piece.kind !== "mark") {
            return document_.createTextNode(piece.kind === "folded" ? `${FOLDED_NOTE} ${piece.text}` : piece.text);
        }

        const mark = document_.createElement("span");

        mark.className = piece.alarm ? "unseen" : "unseen quiet";
        mark.textContent = piece.label;
        // A reader says what the character is, not a bare code.
        mark.setAttribute("role", "img");
        mark.setAttribute("aria-label", unseenName(piece.codePoint));

        return mark;
    });

/**
 * Fills `target` with `parts`, a blank line between them (a command, then its details), marks in place, and gives it a direction of its own
 * (`dir="ltr"`, isolated by the style sheet): a right-to-left letter in a command cannot turn the words around it.
 */
export const fillUnseen = (target: HTMLElement, ...parts: { kind: UnseenKind; text: string }[]): void => {
    const nodes = parts.flatMap(({ kind, text }, index) => [...(index === 0 ? [] : [document.createTextNode("\n\n")]), ...unseenNodes(text, kind)]);

    target.setAttribute("dir", "ltr");
    target.classList.add("isolated");
    target.replaceChildren(...(nodes as Node[]));
};

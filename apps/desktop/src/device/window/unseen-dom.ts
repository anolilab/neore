/**
 * Text an agent wrote, put in an element so that each character nobody would see is a visible, named mark in its place (`U+202E`),
 * made as an element of its own: a command that has the letters `U+202E` typed in it is plain text, and cannot pass for one.
 * Display only. The text that runs or is answered is never read back from here.
 */
import type { UnseenKind } from "@neore/ai/utils/unseen-text";
import { markUnseen, unseenName } from "@neore/ai/utils/unseen-text";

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
export const unseenNodes = (text: string, options: { kind?: UnseenKind } = {}, document_: MarkDocument = document): { alarm: boolean; nodes: unknown[] } => {
    // A text of a million hidden characters must not hang the window: `markUnseen` ends its pieces at a limit, with the rest as one text.
    const { hasAlarm, pieces } = markUnseen(text, options);
    const nodes = pieces.map((piece) => {
        if (piece.kind === "text") {
            return document_.createTextNode(piece.text);
        }

        const mark = document_.createElement("span");

        mark.className = piece.alarm ? "unseen" : "unseen quiet";
        mark.textContent = piece.label;
        // A reader says what the character is, not a bare code.
        mark.setAttribute("role", "img");
        mark.setAttribute("aria-label", `${piece.label}, ${unseenName(piece.codePoint)}`);

        return mark;
    });

    return { alarm: hasAlarm, nodes };
};

/**
 * Fills `target` with `text`, marks in place, and gives it the direction of its own (`dir="ltr"`, isolated by the style sheet): a
 * right-to-left letter in a command cannot turn the words around it. `true` when some mark has no explanation: the card then
 * shows [`UNSEEN_WARNING`] too.
 */
export const fillUnseen = (target: HTMLElement, text: string, options: { kind?: UnseenKind } = {}): boolean => fillUnseenParts(target, [{ ...options, text }]);

/** Fills `target` like `fillUnseen` does, from several texts with a blank line between them (a command, then its details). */
export const fillUnseenParts = (target: HTMLElement, parts: { kind?: UnseenKind; text: string }[]): boolean => {
    let alarm = false;
    const nodes: unknown[] = [];

    for (const [index, part] of parts.entries()) {
        const made = unseenNodes(part.text, { kind: part.kind });

        alarm ||= made.alarm;
        nodes.push(...(index === 0 ? [] : [document.createTextNode("\n\n")]), ...made.nodes);
    }

    target.setAttribute("dir", "ltr");
    target.classList.add("isolated");
    target.replaceChildren(...(nodes as Node[]));

    return alarm;
};

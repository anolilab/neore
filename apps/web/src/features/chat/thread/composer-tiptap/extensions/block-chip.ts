/** What the composer's block chips (`quote-chip.ts`, `prompt-chip.ts`) share: their labels after a locale switch, and where one is added. */
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

/** Repaints each drawn chip's labels, for chips drawn before a locale change. */
const repaints = new WeakMap<HTMLElement, () => void>();

export const repaintChipWith = (dom: HTMLElement, paint: () => void): void => {
    repaints.set(dom, paint);
};

export const refreshChipLabels = (root: HTMLElement): void => {
    for (const chip of root.querySelectorAll<HTMLElement>(":scope :is([data-quote-chip], [data-prompt-chip])")) {
        repaints.get(chip)?.();
    }
};

/** A paragraph with nothing in it, or only a line break (as the composer writes an empty line). */
export const isEmptyLine = (node: ProseMirrorNode): boolean =>
    node.type.name === "paragraph" && node.textContent === "" && node.content.content.every((child) => child.type.name === "hardBreak");

const CHIPS: ReadonlySet<string> = new Set(["promptChip", "quoteChip"]);

/** Where the draft's trailing empty lines start: a chip added there takes their place. The empty line right after a chip is that chip's comment line, and stays. */
export const endOfText = (doc: ProseMirrorNode): number => {
    let from = doc.content.size;

    for (let index = doc.childCount - 1; index > 0; index -= 1) {
        const child = doc.child(index);

        if (!isEmptyLine(child) || CHIPS.has(doc.child(index - 1).type.name)) {
            break;
        }

        from -= child.nodeSize;
    }

    return from;
};

/**
 * PullRequestChip: a pasted link to a pull request, shown as a chip (`owner/repo#123`) that opens the page.
 *
 * The draft keeps the link as text. The node's `renderText` and `leafText` are the link exactly as pasted, so the draft the
 * store holds, the text that is sent, a queued message, a resend and the prompt history all carry the whole address, and
 * the composer's sync (which compares the editor's text with the draft) never rebuilds the chip from plain text while the
 * person types. A draft written from outside the editor (a restore, dictation, a recalled prompt) shows the link as plain text.
 *
 * The chip comes only from a paste (`pullRequestChipPlugin`): a link that is the whole pasted text, alone on its place in the
 * line, outside a code fence or inline code. Undo takes the whole paste back. The node holds one value, the link, which is
 * checked by `parsePullRequestLink` on every way in (the paste and a pasted chip's HTML); the label is derived from it.
 */
import { mergeAttributes, Node } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { AddMarkStep } from "@tiptap/pm/transform";

import { inOpenFence } from "../../composer-paste/paste-plan";
import { parsePullRequestLink } from "../pull-request-link";

const WHITESPACE = /\s/u;
/** Stands for a leaf in the text read around a paste: it is neither a space nor part of a link. */
const LEAF = "\u{FFFC}";

/** The link a chip element carries: the element's own text, never an attribute a pasting page could fill unseen. */
const linkOf = (element: HTMLElement): string => {
    const text = (element.textContent ?? "").trim();

    return parsePullRequestLink(text) === null ? "" : text;
};

/** Whether the caret's place in the line is inside inline code: an odd number of backticks before it on its line. */
const inInlineCode = (textBefore: string): boolean => {
    const line = textBefore.slice(textBefore.lastIndexOf("\n") + 1);

    return (line.match(/`/gu)?.length ?? 0) % 2 === 1;
};

/** The range one paste transaction inserted, in the document after it; `null` when it changed nothing or more than one place. */
const insertedRange = (transaction: Transaction): { from: number; to: number } | null => {
    let found: { from: number; to: number } | null = null;
    let places = 0;

    transaction.mapping.maps.forEach((map, index) => {
        const rest = transaction.mapping.slice(index + 1);

        map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
            places += 1;
            found = { from: rest.mapResult(newStart, -1).pos, to: rest.mapResult(newEnd, 1).pos };
        });
    });

    return places === 1 ? found : null;
};

/** `range` after the transactions that came after the one it was read from; `null` when one of them changed the text inside it. */
const mapThrough = (range: { from: number; to: number }, later: ReadonlyArray<Transaction>): { from: number; to: number } | null => {
    let { from, to } = range;

    for (const transaction of later) {
        let touched = false;

        transaction.mapping.maps.forEach((map) => {
            // A mark step changes no position, so it has no range here; a replacement inside the pasted text is not the plain paste.
            map.forEach((oldStart, oldEnd) => {
                if (oldStart < to && oldEnd > from) {
                    touched = true;
                }
            });
        });

        if (touched) {
            return null;
        }

        from = transaction.mapping.mapResult(from, -1).pos;
        to = transaction.mapping.mapResult(to, 1).pos;
    }

    return { from, to };
};

/** The text of the line around `[from, to)` is one place of its own: a space or an edge of the line on each side. */
const standsAlone = (state: EditorState, from: number, to: number): boolean => {
    const $from = state.doc.resolve(from);
    const before = state.doc.textBetween(Math.max($from.start(), from - 1), from, "\n", LEAF);
    const after = state.doc.textBetween(to, Math.min($from.end(), to + 1), "\n", LEAF);

    return (before === "" || WHITESPACE.test(before)) && (after === "" || WHITESPACE.test(after));
};

/** Turns a pasted link that is wholly the inserted text into a chip, in the paste's own undo step. */
const chipFromPaste = (transactions: ReadonlyArray<Transaction>, state: EditorState): Transaction | null => {
    // The paste is the first transaction; the ones after it (the editor's autolink marks the pasted address) only move or mark text.
    const [paste, ...later] = transactions;
    const chip = state.schema.nodes.pullRequestChip;

    if (paste === undefined || chip === undefined || paste.getMeta("uiEvent") !== "paste" || !paste.docChanged) {
        return null;
    }

    const inserted = insertedRange(paste);
    const range = inserted === null ? null : mapThrough(inserted, later);

    if (range === null || range.from >= range.to) {
        return null;
    }

    const $from = state.doc.resolve(range.from);

    if (!$from.parent.isTextblock || !$from.sameParent(state.doc.resolve(range.to))) {
        return null;
    }

    const text = state.doc.textBetween(range.from, range.to, "\n", LEAF);
    const link = parsePullRequestLink(text);

    if (link === null || !standsAlone(state, range.from, range.to)) {
        return null;
    }

    // Code is plain text here (the composer has no code marks), so a fence or backtick is read from the text before the link.
    const textBefore = state.doc.textBetween(0, range.from, "\n");

    if (inOpenFence(textBefore) || inInlineCode(textBefore)) {
        return null;
    }

    const after = state.doc.textBetween(range.to, Math.min($from.end(), range.to + 1), "\n", LEAF);
    // A space after the chip, so what is typed next does not join the address.
    const content = [chip.create({ url: link.url }), ...(after === "" ? [state.schema.text(" ")] : [])];

    return state.tr.replaceWith(range.from, range.to, content);
};

/**
 * Takes every mark off a chip: the editor's link mark would wrap the chip in an address of the pasting page's choosing (a chip
 * inside `<a href>` in pasted HTML), which a click outside the chip's own link would follow. Looks at the places the changes touched.
 */
const unmarkedChips = (transactions: ReadonlyArray<Transaction>, state: EditorState): Transaction | null => {
    const changed: { from: number; to: number }[] = [];

    for (const transaction of transactions) {
        if (!transaction.docChanged) {
            continue;
        }

        const { mapping } = transaction;

        mapping.maps.forEach((map, index) => {
            const rest = mapping.slice(index + 1);

            map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
                changed.push({ from: rest.mapResult(newStart, -1).pos, to: rest.mapResult(newEnd, 1).pos });
            });
        });

        // A mark step moves no position, so the map above does not show it; its own range does.
        for (const step of transaction.steps) {
            if (step instanceof AddMarkStep) {
                changed.push({ from: mapping.mapResult(step.from, -1).pos, to: mapping.mapResult(step.to, 1).pos });
            }
        }
    }

    const unmark = state.tr;

    for (const { from, to } of changed) {
        state.doc.nodesBetween(Math.max(0, from), Math.min(state.doc.content.size, to), (node, pos) => {
            if (node.type.name === "pullRequestChip" && node.marks.length > 0) {
                unmark.removeMark(pos, pos + node.nodeSize);
            }
        });
    }

    return unmark.docChanged ? unmark : null;
};

const pullRequestChipPlugin = new Plugin({
    appendTransaction: (transactions, _previous, state) => unmarkedChips(transactions, state) ?? chipFromPaste(transactions, state),
    key: new PluginKey("pullRequestChip"),
});

/** The chip's draft text: the link exactly as it was pasted. */
const chipText = (node: ProseMirrorNode): string => String(node.attrs.url ?? "");

const PullRequestChip = Node.create({
    addAttributes() {
        return {
            url: {
                default: "",
                parseHTML: linkOf,
                // The link is the chip's text content (`renderHTML` below); nothing else carries it.
                renderHTML: () => {
                    return {};
                },
            },
        };
    },

    addNodeView() {
        return ({ node }) => {
            const dom = document.createElement("span");
            const link = document.createElement("a");
            const parsed = parsePullRequestLink(chipText(node));

            dom.dataset.pullRequestChip = "";
            dom.contentEditable = "false";
            dom.className = "bg-muted text-muted-foreground mx-0.5 inline-flex items-center rounded-md border px-1.5 py-0.5 text-xs align-baseline";
            link.className = "text-primary underline-offset-2 hover:underline";
            link.rel = "noopener noreferrer";
            link.target = "_blank";

            // Validated again where it is drawn: a node that did not come through the paste still opens nothing but a pull request page.
            if (parsed === null) {
                link.textContent = chipText(node);
            } else {
                link.href = parsed.url;
                link.textContent = parsed.label;
            }

            dom.appendChild(link);

            // Keys and clicks on the link are the link's own, as the quote chip's: Enter on it follows it instead of sending the draft.
            return { dom, stopEvent: (event: Event) => event.target instanceof globalThis.Node && link.contains(event.target) };
        };
    },

    addProseMirrorPlugins() {
        return [pullRequestChipPlugin];
    },

    atom: true,

    // The link as leaf text, so `doc.textBetween` (cursor and paste offsets) counts the same text the draft holds.
    extendNodeSchema(extension) {
        return extension.name === "pullRequestChip" ? { leafText: chipText } : {};
    },

    group: "inline",

    inline: true,

    name: "pullRequestChip",

    parseHTML() {
        return [
            {
                // A chip whose text is not a pull request link is not one: its text is read as the text it is.
                getAttrs: (element) => (linkOf(element) === "" ? false : null),
                tag: "span[data-pull-request-chip]",
            },
        ];
    },

    /** The link is the element's text, so a copy into a rich-text app pastes the address, and pasting it back rebuilds the chip. */
    renderHTML({ HTMLAttributes, node }) {
        return ["span", mergeAttributes(HTMLAttributes, { "data-pull-request-chip": "" }), chipText(node)];
    },

    renderText({ node }) {
        return chipText(node);
    },

    selectable: true,
});

export default PullRequestChip;

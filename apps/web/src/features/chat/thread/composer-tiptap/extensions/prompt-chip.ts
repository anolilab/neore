/**
 * PromptChip: a prompt the app wrote (a fix for a pull request's failing checks, say), shown as a chip that names it, so the
 * person's own words stay readable around it.
 *
 * The draft keeps the whole prompt as text, as it does a quote (`quote-chip.ts`): `renderText` and `leafText` are the prompt, so
 * the draft the store holds, the text that is sent, a queued message, a resend and the prompt history all carry it, and the
 * composer's sync never rebuilds the chip while the person types. A draft written from outside the editor (a restore, a recalled
 * prompt) shows the prompt as plain text, as does "Edit as text". The chip's name opens it: the prompt is then on screen, and what a screen
 * reader reads, exactly as it is sent.
 *
 * A prompt quotes text from a Git host, and the chip shows only its name. So a chip comes from the app alone: pasted HTML is made
 * one only when it holds, word for word, a prompt this editor was given. Any other is pasted as the text it is, all of it on screen.
 */
import { secretTokenParts, stripHiddenText } from "@neore/ai/utils";
import { pullRequestOfLines, wholePullRequestLines } from "@neore/client-runtime";
import type { Editor } from "@tiptap/core";
import { mergeAttributes, Node } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";

import { revealHidden } from "@/lib/reveal-hidden";

import { isLongPaste } from "../../composer-paste/paste-plan";
import { readComposerText } from "../composer-text";
import { plainTextToHtml } from "../plain-text";
import { endOfText, isEmptyLine, repaintChipWith } from "./block-chip";

export interface PromptChipLabels {
    /** What the edit button says, and its name, which starts with that and tells whose button it is. */
    editAsText: string;
    editAsTextOf: (label: string) => string;
    remove: (label: string) => string;
}

export interface PromptChipOptions {
    /** A getter, so each read is in the current locale (`refreshChipLabels` repaints the chips already drawn). */
    labels: () => PromptChipLabels;
}

interface PromptChipStorage {
    /** The name of every prompt this editor was given, by the prompt's text. */
    known: Map<string, string>;
}

const SELECTOR = "[data-prompt-chip]";
/** What `ownPromptsOnly` writes into the marker of a chip it knows; a pasted page's own marker never reaches the parser. */
const KNOWN = "known";

/** The chip's draft text: the prompt, ending its last line. The next paragraph's separator makes the blank line after it. */
const chipText = (node: ProseMirrorNode): string => `${String(node.attrs.text ?? "")}\n`;

const pastedPrompt = (element: Element): string => element.textContent ?? "";

/** One line's text, with the token of a held secret as its chip (`secret-chip.ts`). */
const inlineOf = (line: string): object[] =>
    secretTokenParts(line).flatMap(([text, id]) => [
        ...(text === "" ? [] : [{ text, type: "text" }]),
        ...(id === undefined ? [] : [{ attrs: { id }, type: "secretChip" }]),
    ]);

/** `text` as composer lines. Not `plainTextToHtml`: an empty line there carries a line break, which reads back as one line more. */
const linesOf = (text: string): object[] =>
    text.split("\n").map((line) => {
        return { type: "paragraph", ...(line !== "" && { content: inlineOf(line) }) };
    });

/** Opens a drawn chip and moves focus to it, by the chip's element. */
const opens = new WeakMap<globalThis.Node, () => void>();

const knownPrompts = (editor: Editor): Map<string, string> => (editor.storage as unknown as { promptChip: PromptChipStorage }).promptChip.known;

/**
 * Pasted HTML with its prompt chips settled: one this editor was given is marked with its name, any other becomes the text it holds.
 * Every way HTML comes in from outside (a paste, a drop) passes here before it is parsed.
 */
const ownPromptsOnly = (html: string, known: ReadonlyMap<string, string>): string => {
    if (!html.toLowerCase().includes("data-prompt-chip")) {
        return html;
    }

    const { body } = new DOMParser().parseFromString(html, "text/html");

    for (const element of body.querySelectorAll<HTMLElement>(SELECTOR)) {
        const text = pastedPrompt(element);
        const label = known.get(text);

        if (label === undefined) {
            const line = document.createElement("p");

            for (const [index, part] of text.split("\n").entries()) {
                if (index > 0) {
                    line.appendChild(document.createElement("br"));
                }

                line.appendChild(document.createTextNode(part));
            }

            element.replaceWith(line);
        } else {
            element.dataset.promptChip = KNOWN;
            element.dataset.label = label;
        }
    }

    // eslint-disable-next-line unicorn/prefer-dom-node-html-methods -- `getHTML` is missing in browsers the ES2022 target supports
    return body.innerHTML;
};

const PromptChip = Node.create<PromptChipOptions, PromptChipStorage>({
    addAttributes() {
        return {
            label: {
                default: "",
                parseHTML: (element) => element.dataset.label ?? "",
                renderHTML: () => {
                    return {};
                },
            },
            text: {
                default: "",
                parseHTML: pastedPrompt,
                // The prompt is the chip's content (`renderHTML` below); nothing else carries it.
                renderHTML: () => {
                    return {};
                },
            },
        };
    },

    addNodeView() {
        const { labels } = this.options;

        return ({ editor, getPos, node }) => {
            const label = String(node.attrs.label ?? "");
            const dom = document.createElement("div");
            const name = document.createElement("button");
            const prompt = document.createElement("pre");
            const edit = document.createElement("button");
            const remove = document.createElement("button");
            const paint = (): void => {
                const { editAsText, editAsTextOf, remove: removeLabel } = labels();

                if (edit.textContent !== editAsText) {
                    edit.textContent = editAsText;
                }

                edit.setAttribute("aria-label", editAsTextOf(label));
                remove.setAttribute("aria-label", removeLabel(label));
            };
            /** Shows the prompt under its name, or puts it away again. */
            const show = (isShown: boolean): void => {
                name.setAttribute("aria-expanded", String(isShown));
                prompt.hidden = !isShown;
                // In the page only while it is shown, so the page's own search finds nothing that is not on screen.
                prompt.textContent = isShown ? String(node.attrs.text ?? "") : "";
            };
            /** Puts `content` in the chip's place, as one step Undo takes back, and the caret after it. */
            const replaceWith = (content: object[]): void => {
                const from = getPos();

                if (from === undefined || !editor.isEditable) {
                    return;
                }

                editor
                    .chain()
                    .command(({ tr }) => {
                        closeHistory(tr);

                        return true;
                    })
                    .insertContentAt({ from, to: from + node.nodeSize }, content)
                    .focus()
                    .run();
            };

            dom.dataset.promptChip = "";
            dom.contentEditable = "false";
            dom.setAttribute("role", "group");
            dom.setAttribute("aria-label", label);
            dom.className = "bg-muted text-muted-foreground my-1 flex w-fit max-w-full flex-wrap items-center gap-x-2 rounded-md border px-2 py-1 text-xs";
            name.type = "button";
            name.className =
                "text-foreground max-w-full min-w-0 flex-1 truncate text-start font-medium underline-offset-2 hover:underline pointer-coarse:min-h-11";
            prompt.className = "text-foreground max-h-60 basis-full overflow-auto py-1 font-mono break-words whitespace-pre-wrap";
            prompt.tabIndex = 0;
            name.textContent = label;
            name.title = label;
            edit.type = "button";
            remove.type = "button";
            // 44px on a touch screen (WCAG 2.5.5), the chip's own size on a pointer, as the quote chip's link.
            edit.className = "text-primary inline-flex shrink-0 items-center underline underline-offset-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11";
            remove.className =
                "hover:text-foreground inline-flex size-5 shrink-0 items-center justify-center rounded text-sm leading-none pointer-coarse:min-h-11 pointer-coarse:min-w-11";
            remove.textContent = "×";
            paint();
            show(false);
            opens.set(dom, () => {
                show(true);
                name.focus();
                dom.scrollIntoView({ block: "nearest" });
            });
            name.addEventListener("click", () => {
                show(prompt.hidden !== false);
            });
            edit.addEventListener("click", () => {
                replaceWith(linesOf(chipText(node)));
            });
            remove.addEventListener("click", () => {
                replaceWith([]);
            });
            dom.appendChild(name);

            // Lines of a pull request stay as they are, under the line that says whose they are: a send knows them by it.
            if (pullRequestOfLines(String(node.attrs.text ?? "")) === undefined) {
                dom.appendChild(edit);
            }

            dom.appendChild(remove);
            dom.appendChild(prompt);
            repaintChipWith(dom, paint);

            // Keys and clicks on the buttons and in the open prompt are their own: without this, Enter on one would send the draft.
            return {
                dom,
                stopEvent: (event: Event) =>
                    event.target instanceof globalThis.Node && [name, edit, remove, prompt].some((part) => part.contains(event.target as globalThis.Node)),
            };
        };
    },

    addOptions() {
        return {
            labels: () => {
                return { editAsText: "Edit as text", editAsTextOf: (label) => `Edit as text: ${label}`, remove: (label) => `Remove ${label}` };
            },
        };
    },

    addProseMirrorPlugins() {
        const { editor } = this;

        return [
            new Plugin({
                key: new PluginKey("promptChip"),
                props: { transformPastedHTML: (html) => ownPromptsOnly(html, knownPrompts(editor)) },
            }),
        ];
    },

    addStorage() {
        return { known: new Map() };
    },

    atom: true,

    /** The prompt as leaf text, so `doc.textBetween` (cursor and paste offsets) counts the same text the draft holds. */
    extendNodeSchema(extension) {
        return extension.name === "promptChip" ? { leafText: chipText } : {};
    },

    group: "block",

    name: "promptChip",

    parseHTML() {
        return [{ tag: `div[data-prompt-chip="${KNOWN}"]` }];
    },

    /** The prompt is the element's text, line breaks kept, so a copy into another app pastes it whole. */
    renderHTML({ HTMLAttributes, node }) {
        return ["div", mergeAttributes(HTMLAttributes, { "data-prompt-chip": "" }), ["pre", {}, String(node.attrs.text ?? "")]];
    },

    renderText({ node }) {
        return chipText(node);
    },

    selectable: true,
});

export default PromptChip;

export interface ChipPrompt {
    label: string;
    text: string;
}

/** The prompts that are chips in the draft now, in order. */
export const promptChipsOf = (editor: Editor): ChipPrompt[] => {
    const found: ChipPrompt[] = [];

    editor.state.doc.forEach((node) => {
        if (node.type.name === "promptChip") {
            found.push({ label: String(node.attrs.label ?? ""), text: String(node.attrs.text ?? "") });
        }
    });

    return found;
};

/** Shows the prompt of the chip that stands for `text`, with focus on it. */
export const openPromptChip = (editor: Editor, text: string): void => {
    editor.state.doc.forEach((node, offset) => {
        const dom = node.type.name === "promptChip" && node.attrs.text === text ? editor.view.nodeDOM(offset) : null;

        if (dom) {
            opens.get(dom)?.();
        }
    });
};

/** Forgets the prompts a paste would make chips of: they were given to the account that is leaving. */
export const forgetPrompts = (editor: Editor): void => {
    knownPrompts(editor).clear();
};

/** `draft` as composer lines, with each of `chips` a chip again where its prompt still stands on lines of its own. */
const contentOf = (draft: string, chips: ReadonlyArray<ChipPrompt>): object[] => {
    for (const [index, chip] of chips.entries()) {
        const rest = chips.toSpliced(index, 1);
        const at = `\n${draft}\n`.indexOf(`\n${chip.text}\n`);

        if (at !== -1) {
            // The chip's own text ends its last line (`chipText`), and the next line follows a line break.
            const after = draft.slice(at + chip.text.length + 1);

            return [
                ...(at === 0 ? [] : contentOf(draft.slice(0, at - 1), rest)),
                { attrs: chip, type: "promptChip" },
                ...contentOf(after.startsWith("\n") ? after.slice(1) : after, rest),
            ];
        }
    }

    return linesOf(draft);
};

/** A text from outside the editor as its content: lines of a pull request in it are chips, the rest is plain text. */
export const composerContent = (text: string): object | string => {
    const { quotes } = wholePullRequestLines(text);
    const chips = quotes.map(({ label, text: quote }) => {
        return { label: revealHidden(label).text, text: quote };
    });

    return chips.length === 0 ? plainTextToHtml(text) : { content: contentOf(text, chips), type: "doc" };
};

/**
 * Adds a prompt chip after the draft, on lines of its own (a blank line before it and one after), and returns the draft with it.
 * `draft` is the store's text. It holds no hidden characters, which the editor still can: that is the same draft, and nothing in the
 * editor is touched. Only when an outside change has not reached the editor yet is it brought up to it first, its chips kept.
 */
export const promptChipDraft = (editor: Editor, prompt: ChipPrompt, draft: string): string => {
    if (stripHiddenText(readComposerText(editor)).text !== draft) {
        editor.commands.setContent({ content: contentOf(draft, promptChipsOf(editor)), type: "doc" }, { emitUpdate: false });
    }

    knownPrompts(editor).set(prompt.text, prompt.label);

    const chip = [{ attrs: prompt, type: "promptChip" }, { type: "paragraph" }];

    if (editor.getText().trim() === "") {
        editor.commands.setContent({ content: chip, type: "doc" });
    } else {
        const { doc } = editor.state;
        const from = endOfText(doc);
        const before = doc.resolve(from).nodeBefore;
        const blankLine = before !== null && isEmptyLine(before) ? [] : [{ type: "paragraph" }];

        editor.commands.insertContentAt({ from, to: doc.content.size }, [...blankLine, ...chip]);
    }

    editor.commands.setTextSelection(editor.state.doc.content.size);

    return editor.getText({ blockSeparator: "\n" });
};

/**
 * Whether clipboard HTML is this editor's own prompt chips, with no long text beside them: the editor then pastes it, and the
 * length of the prompts does not make a file of it.
 */
export const pastesOwnPrompt = (editor: Editor, html: string): boolean => {
    if (!html.includes("data-prompt-chip")) {
        return false;
    }

    const { body } = new DOMParser().parseFromString(html, "text/html");
    const chips = [...body.querySelectorAll(SELECTOR)];
    const known = knownPrompts(editor);

    if (chips.length === 0 || chips.some((chip) => !known.has(pastedPrompt(chip)))) {
        return false;
    }

    for (const chip of chips) {
        chip.remove();
    }

    return !isLongPaste(body.textContent ?? "");
};

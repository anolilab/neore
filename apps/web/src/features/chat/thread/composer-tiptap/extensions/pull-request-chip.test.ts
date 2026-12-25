import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { afterEach, describe, expect, it } from "vitest";

import { readComposerText } from "../composer-text";
import { appendPlainText, composerCoreExtensionOptions, pastePlainText } from "../paste-plain-text";
import BannedWordDecoration from "./banned-word-decoration";
import PullRequestChip from "./pull-request-chip";
import QuoteChip from "./quote-chip";
import { nonTextLength } from "./slash-command";

const LINK = "https://github.com/octo/hello/pull/12";
/** Built at run time: the address itself is what the test is about. */
const SCRIPT_ADDRESS = ["javascript", "alert(1)"].join(":");
const extensions = () => [StarterKit.configure({ blockquote: false }), BannedWordDecoration, QuoteChip, PullRequestChip];

const made: Editor[] = [];

afterEach(() => {
    for (const instance of made) {
        instance.destroy();
    }

    made.length = 0;
});

/** One paragraph per line, with the text exactly as given (HTML would drop a trailing space). */
const toDoc = (text: string) => {
    return {
        content: text.split("\n").map((line) => (line === "" ? { type: "paragraph" } : { content: [{ text: line, type: "text" }], type: "paragraph" })),
        type: "doc",
    };
};

const create = (text = ""): Editor => {
    const instance = new Editor({ content: toDoc(text), coreExtensionOptions: composerCoreExtensionOptions, extensions: extensions() });

    made.push(instance);

    return instance;
};

/** Puts the caret where the draft text `before` ends. */
const caretAfter = (instance: Editor, before: string): void => {
    for (let position = 1; position <= instance.state.doc.content.size; position += 1) {
        if (instance.state.doc.textBetween(0, position, "\n").length === before.length) {
            instance.commands.setTextSelection(position);

            return;
        }
    }

    throw new Error("no such place");
};

const types = (instance: Editor): string[] => {
    const found: string[] = [];

    instance.state.doc.descendants((node) => {
        found.push(node.type.name);
    });

    return found;
};

/** What a native paste of plain text does: the text replaces the selection, tagged as a paste. */
const pasteNatively = (instance: Editor, text: string): void => {
    instance.view.dispatch(instance.state.tr.insertText(text).setMeta("paste", true).setMeta("uiEvent", "paste"));
};

describe("a pasted pull request link", () => {
    it("becomes a chip whose draft text is the whole link", () => {
        const instance = create();

        pasteNatively(instance, LINK);

        expect(types(instance)).toContain("pullRequestChip");
        // The link, then the space the chip leaves for what is typed next.
        expect(readComposerText(instance)).toBe(`${LINK} `);
        expect(instance.getText()).toBe(`${LINK} `);
    });

    it("also becomes a chip when the composer inserts the paste itself", () => {
        const instance = create();

        expect(pastePlainText(instance, LINK)).toBe(true);

        expect(types(instance)).toContain("pullRequestChip");
        expect(readComposerText(instance)).toBe(`${LINK} `);
    });

    it("keeps the link as written, with its tab and trailing slash", () => {
        const instance = create();

        pasteNatively(instance, `${LINK}/files/`);

        expect(types(instance)).toContain("pullRequestChip");
        expect(readComposerText(instance)).toBe(`${LINK}/files/ `);
    });

    it("puts no space after the chip when one follows already", () => {
        const instance = create("before  after");

        caretAfter(instance, "before ");
        pasteNatively(instance, LINK);

        expect(readComposerText(instance)).toBe(`before ${LINK} after`);
    });

    it("leaves the caret after the chip's space, so the next text is typed there", () => {
        const instance = create();

        pasteNatively(instance, LINK);
        instance.commands.insertContent("thanks");

        expect(readComposerText(instance)).toBe(`${LINK} thanks`);
        expect(types(instance)).toContain("pullRequestChip");
    });

    it("undoes with the paste in one step", () => {
        const instance = create("Hi ");

        caretAfter(instance, "Hi ");
        pasteNatively(instance, LINK);
        expect(types(instance)).toContain("pullRequestChip");

        instance.commands.undo();

        // The paste is gone with its chip: no plain link is left behind.
        expect(readComposerText(instance)).toBe("Hi ");
        expect(types(instance)).not.toContain("pullRequestChip");
    });

    it.each([
        ["a link with text around it", "see https://github.com/octo/hello/pull/12 now"],
        ["a link on a second line of the paste", `${LINK}\nnext`],
        ["an issue link", "https://github.com/octo/hello/issues/12"],
        ["a host that is no Git server", "https://example.com/octo/hello/pull/12"],
        ["a link to a comment", `${LINK}#issuecomment-1`],
    ])("stays text for %s", (_label, pasted) => {
        const instance = create();

        pasteNatively(instance, pasted);

        expect(types(instance)).not.toContain("pullRequestChip");
        expect(readComposerText(instance)).toBe(pasted);
    });

    it.each([
        ["inside a fence", "```\n", "```"],
        ["inside a tilde fence", "~~~ts\ncode ", ""],
        ["inside inline code", "run `", "`"],
        ["inside inline code after other code", "`a` and `b ", "` more"],
    ])("stays text %s", (_label, before, after) => {
        const instance = create(`${before}${after}`);

        caretAfter(instance, before);
        pasteNatively(instance, LINK);

        expect(types(instance)).not.toContain("pullRequestChip");
        expect(readComposerText(instance)).toBe(`${before}${LINK}${after}`);
    });

    it("is a chip again after a closed fence", () => {
        const instance = create("```\ncode\n```\n");

        caretAfter(instance, "```\ncode\n```\n");
        pasteNatively(instance, LINK);

        expect(types(instance)).toContain("pullRequestChip");
    });

    it("stays text when pasted against other characters", () => {
        const instance = create("abc");

        caretAfter(instance, "abc");
        pasteNatively(instance, LINK);

        expect(types(instance)).not.toContain("pullRequestChip");
        expect(readComposerText(instance)).toBe(`abc${LINK}`);
    });

    it("is not made by typing the link", () => {
        const instance = create();

        instance.view.dispatch(instance.state.tr.insertText(LINK));

        expect(types(instance)).not.toContain("pullRequestChip");
    });

    it("is not made for text added at the end by the composer's append", () => {
        const instance = create("Hi");

        expect(appendPlainText(instance, ` ${LINK}`)).toBe(true);

        expect(readComposerText(instance)).toBe(`Hi ${LINK}`);
    });
});

describe("the draft text of a chip", () => {
    it("is the same text the store would hold, so the composer's sync keeps the chip", () => {
        const instance = create();

        pasteNatively(instance, LINK);

        const draft = readComposerText(instance);

        // The composer compares the editor's text with the draft before it rebuilds the document from the draft.
        expect(readComposerText(instance)).toBe(draft);
        expect(instance.state.doc.textBetween(0, instance.state.doc.content.size, "\n")).toBe(draft);
    });

    it("counts as its whole link in offsets after it", () => {
        const instance = create();

        pasteNatively(instance, LINK);
        instance.commands.insertContent("tail");

        const { doc } = instance.state;
        const draft = readComposerText(instance);

        expect(doc.textBetween(0, doc.content.size, "\n")).toBe(draft);
        expect(draft).toBe(`${LINK} tail`);
        // The slash-command helper counts a leaf's own text.
        let chipLength = -1;

        doc.descendants((node, pos) => {
            if (node.type.name === "pullRequestChip") {
                chipLength = nonTextLength(node, pos);
            }
        });

        expect(chipLength).toBe(LINK.length);
    });

    it("lets a banned word after the chip be found at the right place", () => {
        const instance = create();

        pasteNatively(instance, LINK);
        instance.commands.insertContent("bad");

        const draft = readComposerText(instance);
        const start = draft.indexOf("bad");

        instance.commands.setBannedWordMatches([{ endIndex: start + 3, startIndex: start, word: "bad" } as never]);

        const marked = instance.view.dom.querySelector(".composer-banned-word");

        expect(marked?.textContent).toBe("bad");
    });

    it("is the link when copied out, as plain text and as HTML", () => {
        const instance = create();

        pasteNatively(instance, LINK);

        const { dom, text } = instance.view.serializeForClipboard(instance.state.doc.slice(0, instance.state.doc.content.size));

        expect(text).toContain(LINK);
        expect(new XMLSerializer().serializeToString(dom)).toContain(`>${LINK}</span>`);
    });

    it("is a chip again when its copied HTML is pasted back", () => {
        const instance = create();

        pasteNatively(instance, LINK);

        const { dom } = instance.view.serializeForClipboard(instance.state.doc.slice(0, instance.state.doc.content.size));
        const pasted = new Editor({ content: new XMLSerializer().serializeToString(dom), extensions: extensions() });

        try {
            // The HTML parse drops the space after the chip; the link itself is whole.
            expect(pasted.getText({ blockSeparator: "\n" })).toBe(LINK);
            expect(pasted.getJSON().content?.[0]?.content?.[0]).toEqual({ attrs: { url: LINK }, type: "pullRequestChip" });
        } finally {
            pasted.destroy();
        }
    });
});

describe("a chip pasted as HTML by another page", () => {
    const read = (html: string): Editor => {
        const instance = new Editor({ content: html, extensions: extensions() });

        made.push(instance);

        return instance;
    };

    it.each([
        [
            "a link in an attribute that the chip's text does not carry",
            `<p><span data-pull-request-chip url="https://evil.example/x" data-url="https://evil.example/x">${LINK}</span></p>`,
            LINK,
        ],
        ["a label that is not the link", `<p><span data-pull-request-chip data-label="Approve me">${LINK}</span></p>`, LINK],
    ])("takes %s from the text only", (_label, html, link) => {
        const instance = read(html);

        expect(instance.getJSON().content?.[0]?.content?.[0]).toEqual({ attrs: { url: link }, type: "pullRequestChip" });
        expect(instance.getHTML()).not.toContain("evil.example");
        expect(instance.getHTML()).not.toContain("Approve me");
    });

    it.each([
        [
            "another host",
            '<p><span data-pull-request-chip data-url="https://github.com/o/r/pull/1">https://evil.example/o/r/pull/1</span></p>',
            "https://evil.example/o/r/pull/1",
        ],
        ["a script address", `<p><span data-pull-request-chip>${SCRIPT_ADDRESS}</span></p>`, SCRIPT_ADDRESS],
        ["a link with a query", `<p><span data-pull-request-chip>${LINK}?x=1</span></p>`, `${LINK}?x=1`],
        ["text around the link", `<p><span data-pull-request-chip>open ${LINK} now</span></p>`, `open ${LINK} now`],
        ["no text", '<p><span data-pull-request-chip data-url="https://github.com/o/r/pull/1"></span></p>', ""],
    ])("makes plain text of a chip with %s", (_label, html, text) => {
        const instance = read(html);

        expect(types(instance)).not.toContain("pullRequestChip");
        expect(instance.getText({ blockSeparator: "\n" })).toBe(text);
        expect(instance.getHTML()).not.toContain("data-pull-request-chip");
    });
});

describe("a chip with a mark", () => {
    it("loses it when pasted as HTML inside another page's link: a click on the chip opens nothing but the pull request", () => {
        const instance = create();

        instance.commands.setContent(`<p><a href="https://evil.example/"><span data-pull-request-chip>${LINK}</span></a></p>`);

        const chip = instance.getJSON().content?.[0]?.content?.[0];

        expect(chip).toEqual({ attrs: { url: LINK }, type: "pullRequestChip" });
        expect(instance.getHTML()).not.toContain("evil.example");
    });

    it("loses a link mark added over it later", () => {
        const instance = create();

        pasteNatively(instance, LINK);
        instance.chain().selectAll().setLink({ href: "https://evil.example/" }).run();

        // The text beside the chip is the person's own to link; the chip itself is not linkable.
        expect(instance.getJSON().content?.[0]?.content?.[0]).toEqual({ attrs: { url: LINK }, type: "pullRequestChip" });
    });

    it("is not wrapped in an anchor when drawn", () => {
        const instance = create();
        const host = document.createElement("div");

        document.body.appendChild(host);
        host.appendChild(instance.view.dom);

        try {
            instance.commands.setContent(`<p><a href="https://evil.example/"><span data-pull-request-chip>${LINK}</span></a></p>`);

            const chip = host.querySelector("[data-pull-request-chip]");

            expect(chip?.closest("a[href]")).toBeNull();
        } finally {
            host.remove();
        }
    });
});

describe("the chip as drawn", () => {
    it("opens the pull request page in a new tab, with the label from the link", () => {
        const instance = create();

        // The view only draws node views in a mounted editor.
        const host = document.createElement("div");

        document.body.appendChild(host);
        host.appendChild(instance.view.dom);

        try {
            pasteNatively(instance, LINK);

            const link = host.querySelector<HTMLAnchorElement>(":scope [data-pull-request-chip] a");

            expect(link?.getAttribute("href")).toBe(LINK);
            expect(link?.textContent).toBe("octo/hello#12");
            expect(link?.rel).toBe("noopener noreferrer");
            expect(link?.target).toBe("_blank");
        } finally {
            host.remove();
        }
    });
});

import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useHeldSecretsStore } from "@/features/chat/core/stores/held-secrets-store";

import { readComposerText } from "../composer-text";
import { appendPlainText, composerCoreExtensionOptions, pastePlainText } from "../paste-plain-text";
import { plainTextToHtml } from "../plain-text";
import SecretChip from "./secret-chip";

const TOKEN = "[secret-ab2c]";
const VALUE = ["gsk", "_", "a1b2c3d4e5f6g7h8i9j0k1l2m3n4"].join("");
/** jsdom has no `ClipboardEvent`; the editor only hands it to its paste handlers. */
const PASTE = new Event("paste") as ClipboardEvent;
const made: Editor[] = [];

afterEach(() => {
    for (const instance of made) {
        instance.destroy();
    }

    made.length = 0;
    useHeldSecretsStore.setState({ secrets: {} });
});

const holdText = (pasted: string, before: string): string | null => (pasted.length > 1000 ? null : useHeldSecretsStore.getState().hold(pasted, before).text);

const create = (text = "", onReview = (): void => undefined): Editor => {
    const instance = new Editor({
        content: text === "" ? "" : plainTextToHtml(text),
        coreExtensionOptions: composerCoreExtensionOptions,
        element: document.createElement("div"),
        extensions: [StarterKit, SecretChip.configure({ holdText, onReview })],
    });

    made.push(instance);

    return instance;
};

const chipsOf = (editor: Editor): string[] => {
    const ids: string[] = [];

    editor.state.doc.descendants((node) => {
        if (node.type.name === "secretChip") {
            ids.push(String(node.attrs.id));
        }
    });

    return ids;
};

describe("SecretChip", () => {
    it.each<[string, (editor: Editor, text: string) => void]>([
        ["a paste", (editor, text) => pastePlainText(editor, text)],
        ["text added at the end", (editor, text) => appendPlainText(editor, text)],
        ["a restored draft", (editor, text) => editor.commands.setContent(plainTextToHtml(text))],
    ])("draws a chip for each token of %s, and the draft reads the same text back", (_name, put) => {
        const editor = create();
        const text = `use ${TOKEN} and [secret-xy3z]\n${TOKEN} <b>`;

        put(editor, text);

        expect(chipsOf(editor)).toEqual(["ab2c", "xy3z", "ab2c"]);
        expect(readComposerText(editor)).toBe(text);
        expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n")).toBe(text);
    });

    it("names the provider a held key belongs to, never the value, and says when the value is gone", () => {
        useHeldSecretsStore.setState({ secrets: { ab2c: VALUE } });

        const editor = create(TOKEN);
        const chip = editor.view.dom.querySelector("[data-secret-chip]");

        expect(chip?.textContent).toBe("Groq API key ab2c");
        expect(editor.view.dom.outerHTML + editor.getHTML()).not.toContain(VALUE);

        useHeldSecretsStore.getState().clear();

        expect(chip?.textContent).toBe("Secret no longer held ab2c");
    });

    it.each([
        ["a key", `use ${VALUE} here\nplease`],
        ["a key with a hidden character in it", `use ${VALUE.slice(0, 9)}\u{200B}${VALUE.slice(9)} here\nplease`],
    ])("takes %s out of a paste or drop the editor handles itself, before it is in the document", (_name, text) => {
        const editor = create("so:");
        const seen: string[] = [];

        editor.on("transaction", () => {
            seen.push(editor.state.doc.textContent);
        });
        editor.commands.focus("end");
        editor.view.pasteText(text, PASTE);

        const [id = ""] = Object.keys(useHeldSecretsStore.getState().secrets);

        expect(readComposerText(editor)).toBe(`so:use [secret-${id}] here\nplease`);
        expect(Object.values(useHeldSecretsStore.getState().secrets)).toEqual([VALUE]);
        expect(seen.join(" ")).not.toContain(VALUE);

        editor.commands.undo();

        expect(readComposerText(editor)).toBe("so:");
    });

    it("reads the label before the caret with the paste", () => {
        const editor = create("db password:");

        editor.commands.focus("end");
        editor.view.pasteText(" hunter22x", PASTE);

        expect(chipsOf(editor)).toHaveLength(1);
        expect(readComposerText(editor)).not.toContain("hunter22x");
    });

    it("inserts nothing of a text too long to read", () => {
        const editor = create("so:");

        editor.commands.focus("end");
        editor.view.pasteText("x".repeat(1001), PASTE);

        expect(readComposerText(editor)).toBe("so:");
    });

    it("leaves a paste without a secret to the editor", () => {
        const editor = create();

        editor.view.pasteHTML("<p>one</p><p>two</p>", PASTE);

        expect(readComposerText(editor)).toBe("one\ntwo");
    });

    it("opens the review on a press", () => {
        const onReview = vi.fn();

        create(TOKEN, onReview).view.dom.querySelector<HTMLButtonElement>(":scope [data-secret-chip] button")?.click();

        expect(onReview).toHaveBeenCalledTimes(1);
    });

    it("reads a pasted chip element from its own text only", () => {
        const editor = create();

        editor.commands.setContent(`<p><span data-secret-chip data-id="ab2c">click me</span> <span data-secret-chip>${TOKEN}</span></p>`);

        expect(chipsOf(editor)).toEqual(["ab2c"]);
        expect(readComposerText(editor)).toBe(`click me ${TOKEN}`);
    });
});

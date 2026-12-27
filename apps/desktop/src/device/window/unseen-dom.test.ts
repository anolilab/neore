import { MAX_UNSEEN_PIECES } from "@neore/ai/utils/unseen-text";
import { describe, expect, it } from "vitest";

import type { MarkElement } from "./unseen-dom";
import { unseenNodes } from "./unseen-dom";

class FakeMark implements MarkElement {
    public className = "";

    public textContent: string | null = null;

    public readonly attributes = new Map<string, string>();

    public setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
    }
}

const fakeDocument = {
    createElement: () => new FakeMark(),
    createTextNode: (text: string) => {
        return { text };
    },
};

describe("a command put in an element with its hidden characters in place", () => {
    it("makes each one an element of its own, named for a reader, and keeps the words between", () => {
        const { alarm, nodes } = unseenNodes("ls \u{202E}evil", {}, fakeDocument);

        expect(alarm).toBe(true);
        expect(nodes).toHaveLength(3);
        expect(nodes[0]).toStrictEqual({ text: "ls " });

        const mark = nodes[1] as FakeMark;

        expect(mark.textContent).toBe("U+202E");
        expect(mark.className).toBe("unseen");
        expect(mark.attributes.get("aria-label")).toBe("U+202E, right-to-left override");
        expect(mark.attributes.get("role")).toBe("img");
    });

    it("shows a typed `U+202E` as plain text, never as a mark", () => {
        const { alarm, nodes } = unseenNodes("echo <U+202E>", {}, fakeDocument);

        expect(alarm).toBe(false);
        expect(nodes).toStrictEqual([{ text: "echo <U+202E>" }]);
    });

    it("marks a joiner inside a Persian word, without an alarm", () => {
        const { alarm, nodes } = unseenNodes("\u{645}\u{6CC}\u{200C}\u{62E}", {}, fakeDocument);

        expect(alarm).toBe(false);
        expect((nodes[1] as FakeMark).className).toBe("unseen quiet");
    });
});

describe("a text of very many hidden characters", () => {
    it("draws a bounded number of nodes and writes the rest as text, where each mark stands, with the warning", () => {
        const { alarm, nodes } = unseenNodes(`${"\u{200B}".repeat(MAX_UNSEEN_PIECES * 2)}; rm a\u{200B}b\u{200B}c`, {}, fakeDocument);

        expect(nodes.length).toBeLessThanOrEqual(MAX_UNSEEN_PIECES + 1);
        expect(alarm).toBe(true);
        expect((nodes.at(-1) as { text: string }).text.endsWith("; rm a<U+200B>b<U+200B>c")).toBe(true);
    });

    it("does not warn for many quiet marks that nothing is wrong with", () => {
        const { alarm, nodes } = unseenNodes(`${"\u{A0}".repeat(MAX_UNSEEN_PIECES * 2)}; rm a\u{A0}b`, {}, fakeDocument);

        expect(nodes.length).toBeLessThanOrEqual(MAX_UNSEEN_PIECES + 1);
        expect(alarm).toBe(false);
    });

    it("bounds a text of scattered marks too, and keeps an alarm that comes late", () => {
        const { alarm, nodes } = unseenNodes(`${"a\u{E000}".repeat(100_000)}ls \u{202E}evil`, {}, fakeDocument);

        expect(nodes.length).toBeLessThanOrEqual(MAX_UNSEEN_PIECES + 1);
        expect(alarm).toBe(true);
        expect((nodes.at(-1) as { text: string }).text).toContain("ls <U+202E>evil");
    });
});

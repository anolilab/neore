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
        const nodes = unseenNodes("ls \u{202E}evil", "command", fakeDocument);

        expect(nodes).toHaveLength(3);
        expect(nodes[0]).toStrictEqual({ text: "ls " });

        const mark = nodes[1] as FakeMark;

        expect(mark.textContent).toBe("U+202E");
        expect(mark.className).toBe("unseen");
        expect(mark.attributes.get("aria-label")).toBe("U+202E, right-to-left override");
        expect(mark.attributes.get("role")).toBe("img");
    });

    it("shows a typed `U+202E` as plain text, never as a mark", () => {
        expect(unseenNodes("echo <U+202E>", "command", fakeDocument)).toStrictEqual([{ text: "echo <U+202E>" }]);
    });

    it("marks a joiner inside a Persian word quietly", () => {
        const nodes = unseenNodes("\u{645}\u{6CC}\u{200C}\u{62E}", "command", fakeDocument);

        expect((nodes[1] as FakeMark).className).toBe("unseen quiet");
    });

    it("draws a bounded number of nodes, says so, and writes the rest as text where each mark stands", () => {
        const nodes = unseenNodes(`${"a\u{E000}".repeat(100_000)}ls \u{202E}evil`, "command", fakeDocument);
        const rest = (nodes.at(-1) as { text: string }).text;

        expect(nodes.length).toBeLessThanOrEqual(MAX_UNSEEN_PIECES + 1);
        expect(rest).toContain("too many hidden characters to mark each one");
        expect(rest).toContain("ls <U+202E>evil");
    });
});

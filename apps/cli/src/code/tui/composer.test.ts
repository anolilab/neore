import { describe, expect, it } from "vitest";

import { Composer, layoutComposer, MAX_MESSAGE } from "./composer";
import type { Key } from "./keys";
import { widthOf } from "./text";

const press = (composer: Composer, ...names: string[]): Composer => {
    for (const name of names) {
        const parts = name.split("+");
        const key: Key = { alt: parts.includes("alt"), ctrl: parts.includes("ctrl"), name: parts.at(-1) ?? "", shift: parts.includes("shift"), type: "key" };

        composer.press(key, 10);
    }

    return composer;
};

const written = (text: string, history: string[] = []): Composer => {
    const composer = new Composer(history);

    composer.insert(text);

    return composer;
};

describe("the message being written", () => {
    it("moves and deletes by whole characters", () => {
        const composer = written("a\u{1F468}\u{200D}\u{1F469}e\u{301}");

        press(composer, "backspace");
        expect(composer.text).toBe("a\u{1F468}\u{200D}\u{1F469}");
        press(composer, "left", "delete");
        expect(composer.text).toBe("a");
    });

    it("moves and deletes by words and lines", () => {
        expect(press(written("one two-three"), "ctrl+w").text).toBe("one two-");
        expect(press(written("one two\nthree"), "ctrl+a", "ctrl+k").text).toBe("one two\n");
        expect(press(written("one two\nthree"), "ctrl+u", "ctrl+u", "backspace").text).toBe("one two");
        expect(press(written("one two"), "alt+b", "alt+b", "alt+d").text).toBe(" two");
    });

    it("takes a paste as text: lines and tabs kept, everything active gone", () => {
        expect(written("a\r\nb\tc\u{1B}[2J\u{19}\u{202E}").text).toBe("a\nb\tc");
    });

    it("says when a message is full", () => {
        const composer = written("x".repeat(MAX_MESSAGE - 1));

        expect(composer.insert("ab")).toBe(false);
        expect(composer.text).toHaveLength(MAX_MESSAGE);
    });

    it("goes up and down in the text first, then through the history, and comes back to what was being written", () => {
        const composer = written("first\nsecond", ["old", "older\nstill"]);

        press(composer, "up");
        expect(composer.cursor).toBe(5);
        press(composer, "up");
        expect(composer.text).toBe("older\nstill");
        press(composer, "up", "up");
        expect(composer.text).toBe("old");
        press(composer, "down", "down");
        expect(composer.text).toBe("first\nsecond");
    });

    it("remembers what was sent once", () => {
        const history: string[] = [];
        const composer = written("same", history);

        composer.submit();
        composer.insert("same");
        composer.submit();
        expect(history).toEqual(["same"]);
        expect(composer.text).toBe("");
    });

    it("shows every character of a message that will be sent, also those too long to be drawn as one", () => {
        for (const text of [`${"\u{D4E}".repeat(30)}; rm`, `${"\u{1100}".repeat(20)}; rm`, "a\tb\tc\td"]) {
            const { rows } = layoutComposer(text, 0, 12);

            expect(rows.map((row) => row.text).join("")).toBe(text.split("\t").join(" ".repeat(4)));

            for (const row of rows) {
                expect(widthOf(row.text)).toBeLessThanOrEqual(12);
            }
        }
    });

    it("places the cursor by cells", () => {
        expect(layoutComposer("\u{4F60}\u{597D}x", 1, 10)).toMatchObject({ column: 2, row: 0 });
        expect(layoutComposer("abcd", 4, 4)).toMatchObject({ column: 0, row: 1 });
        expect(layoutComposer("abcdef\ng", 7, 4)).toMatchObject({ column: 0, row: 2, rows: [{ text: "abcd" }, { text: "ef" }, { text: "g" }] });
    });
});

import { describe, expect, it } from "vitest";

import type { InputEvent, Key } from "./keys";
import { KeyDecoder } from "./keys";

const decode = (...chunks: string[]): InputEvent[] => {
    const decoder = new KeyDecoder();

    return chunks.flatMap((chunk) => decoder.read(chunk));
};
const key = (name: string, held: Partial<Key> = {}): Key => {
    return { name, type: "key", ...held };
};

describe("what a terminal sends", () => {
    it.each<[string, string, InputEvent[]]>([
        ["text and Enter", "h\u{E9}llo\r", [{ text: "h\u{E9}llo", type: "text" }, key("enter")]],
        ["control keys", "\u{3}\u{19}\n\u{7F}\t", [key("c", { ctrl: true }), key("y", { ctrl: true }), key("j", { ctrl: true }), key("backspace"), key("tab")]],
        ["arrows in both forms", "\u{1B}[A\u{1B}OB", [key("up"), key("down")]],
        ["held keys", "\u{1B}[1;2A\u{1B}[1;5F\u{1B}[3~", [key("up", { shift: true }), key("end", { ctrl: true }), key("delete")]],
        ["Alt as a prefix", "\u{1B}b\u{1B}\r", [key("b", { alt: true }), key("enter", { alt: true })]],
        [
            "keys reported by number",
            "\u{1B}[13;2u\u{1B}[27;5;13~\u{1B}[121;5u",
            [key("enter", { shift: true }), key("enter", { ctrl: true }), key("y", { ctrl: true })],
        ],
        ["the cursor's place", "\u{1B}[5;7R", [{ column: 7, row: 5, type: "position" }]],
        ["sequences it does not know, whole", "\u{1B}[?1;2c\u{1B}[<0;1;1M\u{1B}P1$r0m\u{1B}\\x", [{ text: "x", type: "text" }]],
    ])("reads %s", (_name, input, events) => {
        expect(decode(input)).toEqual(events);
        // The same when every character arrives alone (a text then arrives in pieces).
        const pieces = decode(...input);

        expect(pieces.filter((event) => event.type !== "text")).toEqual(events.filter((event) => event.type !== "text"));
    });

    it("reads the background colour", () => {
        expect(
            decode("\u{1B}]11;rgb:ffff/ffff/ffff\u{1B}\\", "\u{1B}]11;rgb:00/00/00\u{7}").map((event) =>
                event.type === "background" ? Math.round(event.lightness) : event,
            ),
        ).toEqual([1, 0]);
    });

    it("keeps a paste apart from keys, however it is cut, with what is in it", () => {
        const paste = "\u{1B}[200~rm -rf\r\u{19}\u{1B}[A\u{1B}[201~";

        expect(decode(`${paste}x`)).toEqual([
            { text: "rm -rf\r\u{19}\u{1B}[A", type: "paste" },
            { text: "x", type: "text" },
        ]);
        expect(decode(...paste)).toEqual([{ text: "rm -rf\r\u{19}\u{1B}[A", type: "paste" }]);
    });

    it("tells a lone Escape from the start of a sequence only when nothing follows", () => {
        const decoder = new KeyDecoder();

        expect(decoder.read("\u{1B}")).toEqual([]);
        expect(decoder.isWaiting).toBe(true);
        expect(decoder.flush()).toEqual([key("escape")]);
        expect(decoder.read("\u{1B}")).toEqual([]);
        expect(decoder.read("[A")).toEqual([key("up")]);
        expect(decoder.isWaiting).toBe(false);
    });

    it("reads the rest of a paste that stalled as paste, never as keys, until its end mark or until it is ended", () => {
        const decoder = new KeyDecoder();

        expect(decoder.read("\u{1B}[200~one\r")).toEqual([]);
        expect(decoder.flush()).toEqual([{ text: "one\r", type: "paste" }]);
        expect(decoder.read("two\rthree\u{1B}[20")).toEqual([]);
        expect(decoder.flush()).toEqual([{ text: "two\rthree", type: "paste" }]);
        expect(decoder.read("1~x")).toEqual([{ text: "x", type: "text" }]);
        decoder.read("\u{1B}[200~lost");
        expect(decoder.endPaste()).toEqual([{ text: "lost", type: "paste" }]);
        expect(decoder.read("\r")).toEqual([key("enter")]);
    });

    it("gives up on a sequence that never ends", () => {
        const events = decode(`\u{1B}]${"x".repeat(400)}`);

        expect(events.some((event) => event.type === "text")).toBe(true);
    });
});

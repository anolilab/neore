import { Terminal } from "@xterm/headless";
import { describe, expect, it } from "vitest";

import { parseOsc52 } from "./osc52";

const MAX = 100;
const encode = (text: string): string => Buffer.from(text, "utf8").toString("base64");

describe("parseOsc52", () => {
    it("copies the decoded text for the clipboard selection and for an empty one", () => {
        expect(parseOsc52(`c;${encode("hello")}`, MAX)).toStrictEqual({ kind: "copy", text: "hello" });
        expect(parseOsc52(`;${encode("hello")}`, MAX)).toStrictEqual({ kind: "copy", text: "hello" });
    });

    it("maps the primary and select selections to the one clipboard", () => {
        expect(parseOsc52(`p;${encode("a")}`, MAX)).toStrictEqual({ kind: "copy", text: "a" });
        expect(parseOsc52(`s;${encode("a")}`, MAX)).toStrictEqual({ kind: "copy", text: "a" });
        expect(parseOsc52(`cps;${encode("a")}`, MAX)).toStrictEqual({ kind: "copy", text: "a" });
    });

    it("ignores the cut buffers and unknown selections", () => {
        expect(parseOsc52(`0;${encode("a")}`, MAX)).toStrictEqual({ kind: "ignore" });
        expect(parseOsc52(`q;${encode("a")}`, MAX)).toStrictEqual({ kind: "ignore" });
        expect(parseOsc52(`cx;${encode("a")}`, MAX)).toStrictEqual({ kind: "ignore" });
    });

    it("takes base64 with one padding character, two, or none", () => {
        // "ab" -> "YWI=", "a" -> "YQ==", "abc" -> "YWJj"
        expect(parseOsc52("c;YWI=", MAX)).toStrictEqual({ kind: "copy", text: "ab" });
        expect(parseOsc52("c;YQ==", MAX)).toStrictEqual({ kind: "copy", text: "a" });
        expect(parseOsc52("c;YWJj", MAX)).toStrictEqual({ kind: "copy", text: "abc" });
        // The same text with its padding left off.
        expect(parseOsc52("c;YWI", MAX)).toStrictEqual({ kind: "copy", text: "ab" });
        expect(parseOsc52("c;YQ", MAX)).toStrictEqual({ kind: "copy", text: "a" });
    });

    it("never answers the query form", () => {
        expect(parseOsc52("c;?", MAX)).toStrictEqual({ kind: "ignore" });
        expect(parseOsc52(";?", MAX)).toStrictEqual({ kind: "ignore" });
    });

    it("ignores invalid base64 without throwing", () => {
        for (const payload of ["!!!!", "YW Jj", "YWJj\n", "Y", "YWJjZ", "YQ=A", "YQ=", "YWI==", "Q===", "=", "YQ==YQ=="]) {
            expect(parseOsc52(`c;${payload}`, MAX)).toStrictEqual({ kind: "ignore" });
        }
    });

    it("ignores an empty payload, so it does not clear the clipboard", () => {
        expect(parseOsc52("c;", MAX)).toStrictEqual({ kind: "ignore" });
        expect(parseOsc52(";", MAX)).toStrictEqual({ kind: "ignore" });
    });

    it("ignores data with no selection separator", () => {
        expect(parseOsc52("", MAX)).toStrictEqual({ kind: "ignore" });
        expect(parseOsc52(encode("hello"), MAX)).toStrictEqual({ kind: "ignore" });
    });

    it("ignores text that is not UTF-8", () => {
        // 0xFF 0xFE is never valid UTF-8; a lone continuation byte neither.
        const invalid = Buffer.from([0xff, 0xfe]).toString("base64");
        const lone = Buffer.from([0x80]).toString("base64");

        expect(parseOsc52(`c;${invalid}`, MAX)).toStrictEqual({ kind: "ignore" });
        expect(parseOsc52(`c;${lone}`, MAX)).toStrictEqual({ kind: "ignore" });
    });

    it("keeps multi-byte UTF-8 whole", () => {
        const text = "héllo wörld, 日本語, 👩‍💻";

        expect(parseOsc52(`c;${encode(text)}`, MAX)).toStrictEqual({ kind: "copy", text });
    });

    it("keeps a leading U+FEFF, and a payload of only U+FEFF is not empty", () => {
        expect(parseOsc52(`c;${encode("\u{FEFF}hello")}`, MAX)).toStrictEqual({ kind: "copy", text: "\u{FEFF}hello" });
        expect(parseOsc52(`c;${encode("\u{FEFF}")}`, MAX)).toStrictEqual({ kind: "copy", text: "\u{FEFF}" });
    });

    it("copies text exactly at the limit and refuses one character over, without a partial copy", () => {
        const exact = "a".repeat(MAX);
        const over = "a".repeat(MAX + 1);

        expect(parseOsc52(`c;${encode(exact)}`, MAX)).toStrictEqual({ kind: "copy", text: exact });
        expect(parseOsc52(`c;${encode(over)}`, MAX)).toStrictEqual({ kind: "too-large" });
    });

    it("counts the limit in characters, not bytes, and refuses a payload too long to fit without decoding it", () => {
        const wide = "日".repeat(MAX);

        expect(parseOsc52(`c;${encode(wide)}`, MAX)).toStrictEqual({ kind: "copy", text: wide });
        expect(parseOsc52(`c;${"A".repeat(MAX * 8)}`, MAX)).toStrictEqual({ kind: "too-large" });
    });
});

describe("OSC 52 through the parser", () => {
    const write = (terminal: Terminal, data: string): Promise<void> =>
        new Promise((resolve) => {
            terminal.write(data, resolve);
        });

    it("hands the data after `52;` to a registered handler, and nothing is written back for a query", async () => {
        const terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 24 });
        const seen: string[] = [];
        const replies: string[] = [];

        terminal.onData((data) => {
            replies.push(data);
        });
        terminal.parser.registerOscHandler(52, (data) => {
            seen.push(data);

            return true;
        });

        await write(terminal, `\u{1B}]52;c;${encode("hi")}\u{7}\u{1B}]52;c;?\u{1B}\\`);

        expect(seen).toStrictEqual([`c;${encode("hi")}`, "c;?"]);
        expect(replies).toStrictEqual([]);
        terminal.dispose();
    });
});

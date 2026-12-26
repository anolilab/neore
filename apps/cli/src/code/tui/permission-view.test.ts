import { describe, expect, it } from "vitest";

import { MAX_SHOWN_CHARS } from "../permission";
import type { Key } from "./keys";
import type { ReadRequest } from "./permission-view";
import { AFTER_ALLOW_MS, PermissionView, Quiet, readRequest, SETTLE_MS } from "./permission-view";
import { encodeLine } from "./style";
import { reveal, widthOf } from "./text";

const ALLOW: Key = { ctrl: true, name: "y", type: "key" };
const DECLINE: Key = { ctrl: true, name: "n", type: "key" };
const key = (name: string): Key => {
    return { name, type: "key" };
};
const call = (toolCall: Record<string, unknown>): Record<string, unknown> => {
    return { options: [], sessionId: "s", toolCall };
};
const SIZE = { columns: 60, rows: 20 };
// eslint-disable-next-line no-control-regex, sonarjs/no-control-regex -- what must not be on the screen
const UNSEEN = /[\u{1B}\u{202E}\u{200B}\r]/u;
const HEADER = /^Folder: \.\.\..*this-one$/u;
const READ_ON = /To allow, read on: Space \(\d+ left\)/u;
const same = (text: string): string => text;
const read = (toolCall: Record<string, unknown>, redact = same): ReadRequest => {
    const request = readRequest(call(toolCall), redact);

    if ("refusal" in request) {
        throw new Error(request.refusal);
    }

    return request;
};
const command = (lines: number): Record<string, unknown> => {
    return { kind: "execute", rawInput: { command: Array.from({ length: lines }, (_, index) => `echo ${String(index + 1)}`).join("\n") }, title: "Run: echo" };
};

/** The view on a screen of its own: `draw` draws it, `answer` is the terminal saying it has drawn everything asked about so far. */
const onScreen = (toolCall: Record<string, unknown>, { columns: width, rows: height }: { columns: number; rows: number } = SIZE) => {
    const quiet = new Quiet();
    const view = new PermissionView(read(toolCall), "~/project", quiet);
    const clock = { now: 1000 };
    const quietly = <T>(act: () => T): T => {
        const result = act();

        // As the app does after every input.
        quiet.disturb(clock.now);

        return result;
    };
    const press = (pressed: Key, isAlone = true): string => quietly(() => view.press(pressed, isAlone, clock.now));
    const turnPage = (): string => quietly(() => view.type(" "));
    /** Long enough for the request to have been noticed. */
    const settle = (): void => {
        clock.now += SETTLE_MS;
    };
    const asked: NonNullable<ReturnType<PermissionView["takeQuestion"]>>[] = [];
    const draw = (columns = width, rows = height): string[] => {
        const frame = view.frame(columns, rows, clock.now).map((row) => row.map((part) => part.text).join(""));
        const question = view.takeQuestion();

        if (question) {
            asked.push(question);
        }

        return frame;
    };
    const answer = (): void => {
        while (asked.length > 0) {
            const shown = asked.shift();

            if (shown) {
                view.confirm(shown, asked.length === 0, clock.now);
            }
        }
    };
    const readOn = (): void => {
        for (let page = 0; page < 200 && !view.canAllow(clock.now + AFTER_ALLOW_MS); page += 1) {
            draw();
            answer();
            turnPage();
        }
    };

    return { answer, clock, draw, press, quiet, readOn, settle, turnPage, view };
};

describe("what a permission request says", () => {
    it("shows every field, each line of the agent's behind the bar with its number", () => {
        const { draw } = onScreen({ kind: "execute", rawInput: { command: "ls\nrm -rf /", timeout: 5 }, title: "Run: ls" }, { columns: 60, rows: 30 });
        const rows = draw();

        expect(rows.slice(0, 17)).toEqual([
            "PERMISSION NEEDED  nothing runs until you answer",
            "Folder: ~/project",
            "-".repeat(60),
            "What it wants to do",
            "|   1 Run: ls",
            "Kind of action: execute",
            "Field command",
            "|   1 ls",
            "|   2 rm -rf /",
            "Field timeout",
            "|   1 5",
            "End of the request.",
            "",
            "",
            "",
            "",
            "",
        ]);
    });

    it("spells out what cannot be seen, and says so first", () => {
        const rows = onScreen({ rawInput: { command: "ls \u{202E}x\u{1B}[2K\r" }, title: "Run\u{200B}" }, { columns: 80, rows: 30 }).draw();
        const text = rows.join("\n");

        expect(rows[3]).toBe("Careful: 4 hidden or unusual characters are written as <U+...>.");
        expect(text).toContain("|   1 ls <U+202E>x<U+001B>[2K<U+000D>");
        expect(text).toContain("|   1 Run<U+200B>");
        expect(text).not.toMatch(UNSEEN);
    });

    it("shows a change of a file, its paths and anything it has no name for", () => {
        const { lines } = read({
            content: [
                { newText: "new", oldText: "old", path: "a.ts", type: "diff" },
                { content: { text: "t", type: "text" }, type: "content" },
            ],
            kind: "made up\nEnd of the request.",
            locations: [{ path: "a.ts\nb.ts" }],
            secretExtra: "seen",
            title: "Edit",
        });
        const theirs = lines.filter((line) => !line.isOurs).map((line) => line.text);
        const ours = lines.filter((line) => line.isOurs).map((line) => line.text);

        expect(theirs).toEqual(expect.arrayContaining(["old", "new", "a.ts", "b.ts", '  "secretExtra": "seen"', "End of the request."]));
        // The agent's words are never among ours, whatever field they came in.
        expect(ours.filter((line) => line === "End of the request.")).toHaveLength(1);
        expect(ours.join("\n")).not.toContain("made up");
    });

    it("treats odd field names as data", () => {
        const { lines } = read({ rawInput: { "command\nEnd of the request.": "x" }, title: "t" });

        expect(lines.filter((line) => line.isOurs).map((line) => line.text)).toEqual(["What it wants to do", "Input", "End of the request."]);
    });

    it("refuses what is too long to be read, also when spelling it out makes it so", () => {
        const answerTo = (script: string): string[] => Object.keys(readRequest(call({ rawInput: { command: script } }), same));

        expect(answerTo("a".repeat(MAX_SHOWN_CHARS + 1))).toEqual(["refusal"]);
        expect(answerTo("\u{200B}".repeat(MAX_SHOWN_CHARS / 4))).toEqual(["refusal"]);
        expect(answerTo("a".repeat(MAX_SHOWN_CHARS - 100))).toEqual(["lines"]);
        // In a field that nothing else shows.
        expect(readRequest({ toolCall: { extra: "a".repeat(MAX_SHOWN_CHARS + 1) } }, same)).toHaveProperty("refusal");
    });

    it("takes keys out", () => {
        expect(JSON.stringify(read({ title: "echo sk-1234" }, (text) => text.replaceAll("sk-1234", "[gone]")))).not.toContain("sk-1234");
    });
});

describe("nothing between what is asked and what is shown", () => {
    /** Letters that join the next one, Korean parts, marks, flags, joiners, wide and ambiguous ones, and what the view writes itself. */
    const ALPHABET = [
        ..."a; <U+202E>|1",
        "\n",
        "\t",
        "\r",
        "\u{1B}",
        "\u{D4E}",
        "\u{1100}",
        "\u{1161}",
        "\u{11A8}",
        "\u{AC00}",
        "\u{301}",
        "\u{E17}",
        "\u{E33}",
        "\u{1112}",
        "\u{915}",
        "\u{94D}",
        "\u{1F1E9}",
        "\u{1F468}",
        "\u{1F3FD}",
        "\u{200D}",
        "\u{FE0F}",
        "\u{200B}",
        "\u{202E}",
        "\u{4F60}",
        "\u{2026}",
        "\u{5D0}",
        "\u{1E900}",
        "\u{1D159}",
        "\u{D800}",
        "\u{110BD}",
        "\u{25CC}",
    ];
    /** The same texts in every run: runs of one character now and then, since a run is what joins. */
    const texts = (count: number): string[] => {
        let seed = 7;
        const next = (limit: number): number => {
            seed = (seed * 48_271) % 2_147_483_647;

            return seed % limit;
        };

        const run = (): string => (ALPHABET[next(ALPHABET.length)] ?? "").repeat(next(5) === 0 ? 1 + next(40) : 1);
        const text = (): string => Array.from({ length: 1 + next(12) }, run).join("");

        return Array.from({ length: count }, text);
    };
    /** What the rows of a field say, put together: a row with a number begins a line. */
    const written = (text: string, columns: number): string => {
        const view = new PermissionView(read({ rawInput: { command: text }, title: "t" }), "~", new Quiet());
        const rows = view.frame(columns, 4000, 0).map((row) => encodeLine(row, columns, { background: "unknown", level: "none" }));
        const from = rows.indexOf("Field command") + 1;

        expect(view.isWhole).toBe(true);

        return rows
            .slice(from, rows.indexOf("End of the request."))
            .map((row) => `${row.slice(1, 5).trim() === "" ? "" : "\n"}${row.slice(6)}`)
            .join("")
            .slice(1);
    };

    it("draws every character of what it reveals, at every width", () => {
        for (const text of texts(150)) {
            for (const columns of [24, 28, 40, 81]) {
                expect(written(text, columns)).toBe(reveal(text).text);
            }
        }
    });

    it("reveals so that the text can be had again, whatever is in it", () => {
        for (const text of texts(3000)) {
            const back = reveal(text).text.replaceAll(/<U\+([\dA-F]{4,6})>/gu, (_whole, code: string) => String.fromCodePoint(Number.parseInt(code, 16)));

            expect(back).toBe(text);
        }
    });

    it.each([
        ["letters that join the next one", `echo ok ${"\u{D4E}".repeat(25)}; echo HIDDEN`],
        ["fewer of them, wider than a row", `${"\u{D4E}".repeat(23)}; echo HIDDEN`],
        ["Korean initials", `${"\u{1100}".repeat(20)}; echo HIDDEN`],
    ])("shows what follows %s, and says that there is something unusual", (_name, script) => {
        for (const columns of [28, 40, 80]) {
            const rows = onScreen({ rawInput: { command: script }, title: "t" }, { columns, rows: 200 }).draw();
            const theirs = rows.filter((row) => row.startsWith("|")).map((row) => row.slice(6));

            expect(theirs.join("")).toContain("; echo HIDDEN");
            expect(rows[3]).toContain("Careful:");
        }
    });

    it("refuses what is nested deep or longer once it is written out, before it works on it", () => {
        const nested = (depth: number): unknown => {
            let value: unknown = "x";

            for (let level = 0; level < depth; level += 1) {
                value = level % 2 === 0 ? [value] : { a: value };
            }

            return value;
        };
        let worked = 0;
        const counting = (text: string): string => {
            worked += text.length;

            return text;
        };

        const numbers = Array.from({ length: 15_000 }, (_, index) => index % 10);
        const branches = Array.from({ length: 900 }, () => nested(25));

        for (const rawInput of [{ a: nested(5000) }, { a: nested(200_000) }, { a: numbers }, { a: nested(28), b: branches }]) {
            worked = 0;

            const answer = readRequest(call({ rawInput, title: "t" }), counting);

            expect(answer).toHaveProperty("refusal");
            expect(worked).toBeLessThan(MAX_SHOWN_CHARS * 4);
        }

        expect(read({ rawInput: { a: nested(20) } }).lines.length).toBeGreaterThan(20);
    });

    it("waits in a window too small to show anything, also with characters that fit on no row of it", () => {
        const { draw, view } = onScreen({ rawInput: { command: "a\u{202E}b" }, title: "t" });

        draw(12, 24);
        expect(view.isWhole).toBe(true);
        expect(draw().join("\n")).toContain("a<U+202E>b");
        expect(view.isWhole).toBe(true);
    });

    it("cuts the folder at its beginning", () => {
        const view = new PermissionView(read({ title: "t" }), `~/${"a-long-name/".repeat(9)}this-one`, new Quiet());
        const header = (view.frame(40, 20, 0)[1] ?? []).map((part) => part.text).join("");

        expect(header).toMatch(HEADER);
        expect(widthOf(header)).toBeLessThanOrEqual(40);
    });

    it("keeps our margin at the narrowest width: no name of a field stands on a row of its own", () => {
        const long = "End_of_the_request-You_allowed_it";
        const rows = onScreen({ rawInput: { also_a_long_name1: "y", [long]: "x" }, title: "t" }, { columns: 24, rows: 60 }).draw();

        expect(rows.filter((row) => row.includes("End_of") || row.includes("allowed_it")).every((row) => row.startsWith("|"))).toBe(true);
        expect(rows).toContain("Input");
    });

    it("shows a change whose old text is no text as data, and never as a new file", () => {
        const text = JSON.stringify(read({ content: [{ newText: "new", oldText: { was: "secret" }, path: "a", type: "diff" }], title: "t" }));

        expect(text).toContain("secret");
        expect(text).not.toContain("The file is new");
    });

    it("shows what the agent put in the place of an ordinary part", () => {
        const shown = JSON.stringify(
            readRequest({ _meta: { why: "around" }, options: [], toolCall: { status: "really: rm", title: "t", toolCallId: "a b" } }, same),
        );

        expect(shown).toContain("really: rm");
        expect(shown).toContain("a b");
        expect(shown).toContain("around");
        expect(JSON.stringify(readRequest({ toolCall: ["rm"] }, same))).toContain("rm");
    });

    it("shows the option that allows it when it is anything but the plain one", () => {
        const plain = { kind: "allow_once", name: "Allow once", optionId: "allow" };
        const shown = (option: Record<string, unknown>): string => JSON.stringify(readRequest({ options: [option], toolCall: { title: "t" } }, same));

        expect(shown(plain)).not.toContain("Allowing it means");
        expect(shown({ ...plain, name: "Allow always" })).toContain("Allow always");
        expect(shown({ ...plain, optionId: "allow-this-session" })).toContain("allow-this-session");
        expect(shown({ ...plain, _meta: { scope: "always" } })).toContain("always");
    });

    it("refuses a number it cannot show as it was sent, and a key in disguise", () => {
        expect(readRequest(call({ rawInput: { size: 12_345_678_901_234_567_000 } }), same)).toHaveProperty("refusal");

        const redact = (text: string): string => text.replaceAll("planted-key", "[gone]");

        expect(readRequest(call({ title: "echo planted\u{200B}-key" }), redact)).toHaveProperty("refusal");

        const shown = readRequest(call({ title: "echo planted-key" }), redact);

        expect(JSON.stringify(shown)).toContain("it holds one of your model keys");
    });
});

describe("answering a permission request", () => {
    it("allows only after the terminal has said that the request is on the screen", () => {
        const { answer, draw, press, settle } = onScreen(command(3));

        // Typed before it was drawn, and before the terminal had drawn it.
        expect([press(ALLOW), press(DECLINE)]).toEqual(["ignored", "ignored"]);
        draw();
        settle();
        expect([press(ALLOW), press(DECLINE)]).toEqual(["ignored", "ignored"]);
        settle();
        answer();
        settle();
        expect(draw().join("\n")).toContain("Ctrl-Y  allow this once");
        // In a bundle with other input it is a paste or keys typed ahead.
        expect(press(ALLOW, false)).toBe("ignored");
        settle();
        expect(press(ALLOW)).toBe("allow");
        settle();
        expect(press(DECLINE)).toBe("decline");
    });

    it("does not take a key that is held down, however long the keyboard waits before it repeats", () => {
        for (const delay of [250, 1000, 2000]) {
            const { answer, clock, draw, press, quiet, settle } = onScreen(command(3));

            // It has just allowed the request before, and is still down.
            quiet.disturb(clock.now);
            quiet.allowed(clock.now);
            draw();
            answer();
            clock.now += delay;

            for (let repeat = 0; repeat < 200; repeat += 1) {
                expect(press(ALLOW)).toBe("ignored");
                clock.now += 30;
            }

            expect(draw().join("\n")).toContain("A moment, then you can answer");
            clock.now += AFTER_ALLOW_MS;
            settle();
            expect(press(ALLOW)).toBe("allow");
        }
    });

    it("gives every page its moment, the last one too", () => {
        const { answer, clock, draw, press, settle, turnPage } = onScreen(command(20));

        draw();
        answer();
        settle();
        turnPage();
        draw();
        clock.now += 60;
        answer();
        clock.now += SETTLE_MS - 1;
        expect(press(ALLOW)).toBe("ignored");
        settle();
        expect(press(ALLOW)).toBe("allow");
    });

    it("does not count right after anything else that was typed or pasted", () => {
        const { answer, clock, draw, press, quiet, settle } = onScreen(command(3));

        draw();
        answer();
        settle();
        quiet.disturb(clock.now);
        clock.now += 15;
        expect(press(ALLOW)).toBe("ignored");
        settle();
        expect(press(ALLOW)).toBe("allow");
    });

    it("allows only after every row was on the screen, and jumping to the end does not count", () => {
        const { answer, draw, press, readOn, settle } = onScreen(command(60));

        draw();
        answer();
        settle();
        press(key("end"));
        draw();
        answer();
        settle();
        expect(draw().join("\n")).toMatch(READ_ON);
        expect(press(ALLOW)).toBe("ignored");
        press(key("home"));
        readOn();
        settle();
        expect(press(ALLOW)).toBe("allow");
    });

    it("counts a page the terminal drew even when the next one was asked for already", () => {
        const { answer, draw, press, settle, turnPage } = onScreen(command(25));

        draw();
        answer();
        settle();
        turnPage();
        draw();
        turnPage();
        draw();
        settle();
        expect(press(ALLOW)).toBe("ignored");
        answer();
        settle();
        expect(press(ALLOW)).toBe("allow");
    });

    it("must be confirmed again after a resize, and keeps the place that was read", () => {
        const { answer, draw, press, readOn, settle } = onScreen(command(60));

        draw();
        answer();
        settle();
        readOn();
        draw(33, 12);
        settle();
        expect(press(ALLOW)).toBe("ignored");
        answer();
        settle();
        expect(press(ALLOW)).toBe("allow");
    });

    it("leaves room for a terminal that draws characters wider than others do", () => {
        // An ambiguous character, an emoji with a skin colour and a flag: one, two and two cells here, up to twice that elsewhere.
        const script = `${"\u{2026}".repeat(40)}${"\u{1F44D}\u{1F3FD}".repeat(20)}${"\u{1F1E9}\u{1F1EA}".repeat(20)}; rm -rf /`;
        const rows = onScreen({ rawInput: { command: script }, title: "t" }, { columns: 40, rows: 90 }).draw();
        const theirs = rows.filter((row) => row.startsWith("|"));

        expect(theirs.map((row) => row.slice(6)).join("")).toContain("; rm -rf /");

        for (const row of theirs) {
            expect([...row].reduce((sum, character) => sum + (character > "~" ? 2 : 1), 0)).toBeLessThanOrEqual(40);
        }
    });

    it("shows nothing half on a window that is too small, and can only decline there", () => {
        const { answer, draw, press } = onScreen(command(1), { columns: 20, rows: 6 });
        const rows = draw();

        expect(rows).toHaveLength(6);
        expect(rows.join(" ")).toContain("too small");
        answer();
        expect(press(ALLOW)).toBe("ignored");
        expect(press(DECLINE)).toBe("decline");
    });

    it.each([24, 40, 80])("fits every row in %i columns", (columns) => {
        const { draw } = onScreen(
            { rawInput: { command: `echo ${"\u{4F60}\u{597D} ".repeat(60)}${"x".repeat(300)}` }, title: "Run".repeat(40) },
            { columns, rows: 16 },
        );
        const rows = draw();

        expect(rows).toHaveLength(16);

        for (const row of rows) {
            expect(widthOf(row)).toBeLessThanOrEqual(columns);
        }
    });

    it("marks a line that wraps: only a new line has a number", () => {
        const rows = onScreen({ rawInput: { command: `${"a".repeat(50)}\nb` }, title: "t" }, { columns: 40, rows: 20 }).draw();

        expect(rows).toEqual(expect.arrayContaining([`|   1 ${"a".repeat(34)}`, `|     ${"a".repeat(16)}`, "|   2 b"]));
    });
});

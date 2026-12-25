import { describe, expect, it } from "vitest";

import { MAX_SHOWN_CHARS } from "../permission";
import type { Key } from "./keys";
import type { ReadRequest } from "./permission-view";
import { PermissionView, readRequest, SETTLE_MS } from "./permission-view";
import { widthOf } from "./text";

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
    const view = new PermissionView(read(toolCall), "~/project");
    const clock = { now: 1000 };
    const press = (pressed: Key, isAlone = true): string => view.press(pressed, isAlone, clock.now);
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
        for (let page = 0; page < 200 && !view.canAllow(clock.now); page += 1) {
            draw();
            answer();
            view.type(" ");
        }
    };

    return { answer, clock, draw, press, readOn, settle, view };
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

describe("answering a permission request", () => {
    it("allows only after the terminal has said that the request is on the screen", () => {
        const { answer, draw, press, settle } = onScreen(command(3));

        // Typed before it was drawn, and before the terminal had drawn it.
        expect([press(ALLOW), press(DECLINE)]).toEqual(["ignored", "ignored"]);
        draw();
        settle();
        expect([press(ALLOW), press(DECLINE)]).toEqual(["ignored", "ignored"]);
        answer();
        settle();
        expect(draw().join("\n")).toContain("Ctrl-Y  allow this once");
        // In a bundle with other input it is a paste or keys typed ahead.
        expect(press(ALLOW, false)).toBe("ignored");
        expect(press(ALLOW)).toBe("allow");
        expect(press(DECLINE)).toBe("decline");
    });

    it("does not take the key that is still held down from the request before", () => {
        const { answer, clock, draw, press, settle } = onScreen(command(3));

        draw();
        answer();

        // A held key repeats, however long.
        for (let repeat = 0; repeat < 100; repeat += 1) {
            clock.now += 30;
            expect(press(ALLOW)).toBe("ignored");
        }

        expect(draw().join("\n")).toContain("Waiting for your terminal");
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
        expect(draw().join("\n")).toMatch(READ_ON);
        expect(press(ALLOW)).toBe("ignored");
        press(key("home"));
        readOn();
        expect(press(ALLOW)).toBe("allow");
    });

    it("counts a page the terminal drew even when the next one was asked for already", () => {
        const { answer, draw, press, settle, view } = onScreen(command(25));

        draw();
        answer();
        settle();
        view.type(" ");
        draw();
        view.type(" ");
        draw();
        expect(press(ALLOW)).toBe("ignored");
        answer();
        expect(press(ALLOW)).toBe("allow");
    });

    it("must be confirmed again after a resize, and keeps the place that was read", () => {
        const { answer, draw, press, readOn, settle } = onScreen(command(60));

        draw();
        answer();
        settle();
        readOn();
        draw(33, 12);
        expect(press(ALLOW)).toBe("ignored");
        answer();
        expect(press(ALLOW)).toBe("allow");
    });

    it("leaves room for a terminal that draws characters wider than others do", () => {
        // An ambiguous character, an emoji with a skin colour and a flag: one, two and two cells here, up to twice that elsewhere.
        const script = `${"\u{2026}".repeat(40)}${"\u{1F44D}\u{1F3FD}".repeat(20)}${"\u{1F1E9}\u{1F1EA}".repeat(20)}; rm -rf /`;
        const rows = onScreen({ rawInput: { command: script }, title: "t" }, { columns: 40, rows: 40 }).draw();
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

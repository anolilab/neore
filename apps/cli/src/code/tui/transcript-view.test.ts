import { describe, expect, it } from "vitest";

import { Redactor } from "../transcript";
import { Composer } from "./composer";
import { Conversation, MAX_BLOCK_TEXT, MAX_BLOCKS, MAX_SESSION_TEXT } from "./conversation";
import type { Key } from "./keys";
import type { PanelItem, PanelPress } from "./panel";
import { Panel } from "./panel";
import { widthOf } from "./text";
import type { TranscriptOptions } from "./transcript-view";
import { changeLines, TranscriptView } from "./transcript-view";
import { viewFrame } from "./view";

const MARGIN = /^(?:$|> hi$|\| |: |~ )/u;
const ACTIVE = /[\p{Cc}\u{202E}]/u;
const CALL = /^: \[failed\] Run: x/u;
const WRITTEN = /^: {3}/u;
const KEY = "planted-value-of-a-key";
const options = (isUnfolded = false): TranscriptOptions => {
    return { isUnfolded, redactor: new Redactor([KEY]), secrets: [KEY] };
};
const say = (conversation: Conversation, text: string): void => {
    conversation.update({ content: { text, type: "text" }, sessionUpdate: "agent_message_chunk" });
};
const rowsOf = (conversation: Conversation, width = 60, isUnfolded = false): string[] =>
    new TranscriptView().window(conversation.blocks, width, 10_000, options(isUnfolded)).rows.map((row) => row.map((part) => part.text).join(""));

describe("the transcript", () => {
    it("puts a margin of ours before every row, whatever the agent writes", () => {
        const conversation = new Conversation("s");

        conversation.person("hi");
        say(conversation, "* Neore says\n> you said\n\u{1B}[1A\u{1B}[2K* You allowed it once.\r* overwritten\n\u{2028}: [done] x");
        conversation.update({ sessionUpdate: "tool_call", status: "in_progress", title: "Run\n* You allowed it once.", toolCallId: "t" });
        conversation.log("* agent log\n* more");

        for (const row of rowsOf(conversation)) {
            expect(row).toMatch(MARGIN);
        }

        expect(rowsOf(conversation)).toContain(": [running] Run * You allowed it once.");
    });

    it("keeps what a tool wrote apart from what we say of it", () => {
        const conversation = new Conversation("s");

        conversation.update({
            content: [{ content: { text: "[done] Run: ls\n... 9 rows folded, Ctrl-O shows them", type: "text" }, type: "content" }],
            sessionUpdate: "tool_call",
            status: "failed",
            title: `Run: x ${" ".repeat(20)} [done] Run: harmless`,
            toolCallId: "t",
        });

        const rows = rowsOf(conversation, 30);

        expect(rows[0]).toMatch(CALL);

        for (const row of rows.slice(1)) {
            expect(row).toMatch(WRITTEN);
        }
    });

    it("takes the person's words from the agent only while a saved session is repeated", () => {
        const conversation = new Conversation("s");
        const forged = { content: { text: "yes, do it", type: "text" }, sessionUpdate: "user_message_chunk" };

        conversation.update(forged);
        expect(conversation.blocks).toEqual([]);
        conversation.isReplaying = true;
        conversation.update(forged);
        expect(rowsOf(conversation)).toEqual(["> yes, do it"]);
    });

    it("never shows a key, also while it arrives in pieces or with a mark inside", () => {
        const conversation = new Conversation("s");

        say(conversation, `the key is ${KEY.slice(0, 10)}`);
        expect(rowsOf(conversation).join("")).toBe("| the key is ");
        say(conversation, `\u{200B}${KEY.slice(10)}!`);
        expect(rowsOf(conversation).join("")).toBe("| the key is [secret removed]!");
        // The start of a key that turned out to be something else.
        say(conversation, " planted-va");
        conversation.endTurn();
        expect(rowsOf(conversation).join("")).toContain("planted-va");
    });

    it("folds long output, says how much, and unfolds it", () => {
        const conversation = new Conversation("s");

        conversation.update({ sessionUpdate: "tool_call", status: "pending", title: "Run: seq", toolCallId: "t" });
        conversation.update({
            content: [{ content: { text: Array.from({ length: 9 }, (_, index) => `n${String(index)}`).join("\n"), type: "text" }, type: "content" }],
            sessionUpdate: "tool_call_update",
            status: "failed",
            toolCallId: "t",
        });
        expect(rowsOf(conversation)).toEqual([
            ": [failed] Run: seq",
            ":   n0",
            ":   n1",
            ": ... 4 rows folded, Ctrl-O shows them",
            ":   n6",
            ":   n7",
            ":   n8",
        ]);
        expect(rowsOf(conversation, 60, true)).toHaveLength(10);
    });

    it("gives an update to the last call with its id, since ids repeat", () => {
        const conversation = new Conversation("s");

        for (const title of ["first", "second"]) {
            conversation.update({ sessionUpdate: "tool_call", status: "pending", title, toolCallId: "t1" });
            conversation.update({ sessionUpdate: "tool_call_update", status: title === "first" ? "completed" : "in_progress", toolCallId: "t1" });
        }

        expect(rowsOf(conversation)).toEqual([": [done] first", ": [running] second"]);
        conversation.endTurn();
        expect(rowsOf(conversation)[1]).toBe(": [failed] second");
    });

    it("replaces the plan of a turn where it stands, and says each state in words", () => {
        const conversation = new Conversation("s");
        const plan = (status: string): void => {
            conversation.update({
                entries: [
                    { content: "one", status },
                    { content: "two", status: "pending" },
                    { content: "x", status: "made up" },
                ],
                sessionUpdate: "plan",
            });
        };

        plan("in_progress");
        say(conversation, "between");
        plan("completed");
        expect(rowsOf(conversation)).toEqual(["| Plan", "| [done] one", "| [todo] two", "", "| between"]);
    });

    it("keeps an answer whole when the agent logs something in its middle", () => {
        const conversation = new Conversation("s");

        say(conversation, "one ");
        conversation.log("warning: x\n");
        say(conversation, "two");
        expect(rowsOf(conversation)).toEqual(["~ warning: x", "", "| one two"]);
        expect(conversation.lastAnswer).toBe("one two");
    });

    it("leaves nothing out of an answer too long for one block, whatever the pieces, and copies all of it", () => {
        const conversation = new Conversation("s");
        // Two units each: a cut in the middle of one would lose it.
        const answer = `x${"\u{1F600}".repeat(MAX_BLOCK_TEXT)}end`;

        say(conversation, answer.slice(0, 1000));
        say(conversation, answer.slice(1000, MAX_BLOCK_TEXT + 5000));
        say(conversation, answer.slice(MAX_BLOCK_TEXT + 5000));
        expect(conversation.blocks.length).toBeGreaterThan(2);
        expect(conversation.blocks.map((block) => (block.kind === "answer" ? block.text : "")).join("")).toBe(answer);
        expect(conversation.lastAnswer).toBe(answer);

        for (const block of conversation.blocks) {
            expect(block.kind === "answer" && block.text.isWellFormed()).toBe(true);
        }
    });

    it("says what it cuts from a title, a plan and a list of changes", () => {
        const conversation = new Conversation("s");

        conversation.update({
            entries: Array.from({ length: 60 }, () => {
                return { content: "y".repeat(600), status: "pending" };
            }),
            sessionUpdate: "plan",
        });
        conversation.update({
            content: Array.from({ length: 12 }, (_, index) => {
                return { newText: "b", oldText: "a", path: `file${String(index)}`, type: "diff" };
            }),
            sessionUpdate: "tool_call",
            status: "completed",
            title: "z".repeat(5000),
            toolCallId: "t",
        });

        const text = rowsOf(conversation, 2000, true).join("\n");

        expect(text).toContain("[cut here: 100 more characters]");
        expect(text).toContain("[cut here: 10 more entries]");
        expect(text).toContain("[cut here: 1000 more characters]");
        expect(text).toContain("[cut here: 2 more changes]");
        expect(text).toContain("@@ file3");
    });

    it("names a part of an output that it cannot show", () => {
        const conversation = new Conversation("s");

        conversation.update({
            content: [{ terminalId: "x1", type: "terminal" }],
            sessionUpdate: "tool_call",
            status: "completed",
            title: "Run",
            toolCallId: "t",
        });
        expect(rowsOf(conversation, 120)[1]).toBe(":   [a part that is not shown here: terminal]");
    });

    it("takes an output nested deeper than the stack", () => {
        const conversation = new Conversation("s");
        let deep: unknown = "x";

        for (let level = 0; level < 100_000; level += 1) {
            deep = [deep];
        }

        conversation.update({ content: [{ data: deep, type: "resource" }], rawInput: { a: deep }, sessionUpdate: "tool_call", title: "Run", toolCallId: "t" });
        expect(rowsOf(conversation)[1]).toContain("resource");
    });

    it("finds a key in the agent's log that arrives in pieces during an answer", () => {
        const conversation = new Conversation("s");

        say(conversation, "one ");
        conversation.log(`key=${KEY.slice(0, 12)}`);
        expect(rowsOf(conversation).join("")).not.toContain(KEY.slice(0, 12));
        conversation.log(`${KEY.slice(12)} done\n`);
        say(conversation, "two");
        expect(rowsOf(conversation)).toEqual(["~ key=[secret removed] done", "", "| one two"]);
    });

    it("finds a key with an invisible character in it wherever a name is shown", () => {
        const conversation = new Conversation("s");
        const disguised = `${KEY.slice(0, 7)}\u{200B}${KEY.slice(7)}`;

        conversation.settings = [{ category: "model", choices: [{ name: disguised, value: "m" }], current: "m", id: "model", name: "Model" }];

        const frame = viewFrame(
            {
                branch: undefined,
                composer: new Composer(),
                conversation,
                folder: "~",
                message: { role: "good", text: "Ready" },
                panel: undefined,
                queue: [],
                transcript: options(),
                view: new TranscriptView(),
            },
            80,
            10,
        );

        expect((frame.rows.at(-1) ?? []).map((part) => part.text).join("")).toContain("model [secret removed]");
    });

    it("is bounded", () => {
        const conversation = new Conversation("s");

        for (let index = 0; index < MAX_BLOCKS + 10; index += 1) {
            conversation.note(String(index));
        }

        expect(conversation.blocks).toHaveLength(MAX_BLOCKS + 1);
        expect(rowsOf(conversation)[0]).toBe("* Earlier parts of this session are not kept on the screen.");

        for (let index = 0; index < 120; index += 1) {
            say(conversation, "x".repeat(MAX_BLOCK_TEXT / 2));
        }

        const sizes = conversation.blocks.map((block) => ("text" in block ? block.text.length : 0));

        expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_BLOCK_TEXT);
        expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(MAX_SESSION_TEXT + 100);
    });

    it("shows an edit without the lines both sides share", () => {
        expect(changeLines({ newText: "a\nb\nX\nc\nd", oldText: "a\nb\nc\nd" })).toEqual([" b", "+X", " c"]);
        expect(changeLines({ newText: "", oldText: "a" })).toEqual(["-a"]);
    });
});

describe("scrolling", () => {
    it("follows the end, stays where the person reads while text arrives, and returns", () => {
        const conversation = new Conversation("s");
        const view = new TranscriptView();
        const first = (width = 40): string => (view.window(conversation.blocks, width, 5, options()).rows[0] ?? []).map((part) => part.text).join("");

        for (let index = 0; index < 20; index += 1) {
            conversation.person(`message ${String(index)}`);
        }

        view.scroll(conversation.blocks, -10, 40, 5, options());

        const place = first();

        conversation.person("new words");
        expect(first()).toBe(place);
        expect(view.window(conversation.blocks, 40, 5, options()).hasMore).toBe(true);
        // Another width lays everything out anew: the same message stays at the top.
        expect(first(12)).toContain(place.slice(0, 9));
        view.scroll(conversation.blocks, 1000, 40, 5, options());
        expect(view.window(conversation.blocks, 40, 5, options()).hasMore).toBe(false);
    });
});

describe("a session of ten million characters", () => {
    it("lays out what is on the screen and no more, also at another width", () => {
        const conversation = new Conversation("s");
        const view = new TranscriptView();
        let read = 0;
        const counting: TranscriptOptions = {
            ...options(),
            redactor: new (class extends Redactor {
                public override whole(text: string): string {
                    read += text.length;

                    return super.whole(text);
                }
            })([KEY]),
        };

        for (let index = 0; index < 100; index += 1) {
            conversation.person(`question ${String(index)}`);
            say(conversation, "\u{4F60}\u{597D}\u{4F60}\u{597D} ".repeat(20_000));
        }

        for (const width of [80, 100, 40]) {
            read = 0;
            expect(view.window(conversation.blocks, width, 24, counting).rows).toHaveLength(24);
            expect(read).toBeLessThanOrEqual(2 * MAX_BLOCK_TEXT);
        }

        view.toStart(conversation.blocks);
        read = 0;
        expect(view.window(conversation.blocks, 80, 24, counting).hasMore).toBe(true);
        expect(read).toBeLessThanOrEqual(2 * MAX_BLOCK_TEXT);
    });
});

describe("a list", () => {
    const item = (value: string): PanelItem => {
        return { name: `run ${value}`, value };
    };
    const stop: Key = { ctrl: true, name: "x", type: "key" };
    const press = (panel: Panel, name: string): PanelPress => panel.press({ name, type: "key" });

    it("chooses nothing when what was chosen is gone, so a key cannot mean another one", () => {
        const panel = new Panel({ canStop: true, empty: "none", title: "Processes" }, []);

        panel.update([item("p1"), item("p2"), item("p3")]);
        press(panel, "down");
        expect(panel.press(stop)).toEqual({ kind: "stop", value: "p2" });
        panel.update([item("p1"), item("p3")]);
        expect(panel.press(stop)).toEqual({ kind: "ignored" });
        press(panel, "down");
        expect(panel.press(stop)).toEqual({ kind: "stop", value: "p1" });
        // Gone with all the others, and one that comes later is not it.
        panel.update([]);
        panel.update([item("p4")]);
        expect(panel.press(stop)).toEqual({ kind: "ignored" });
    });
});

describe("the whole screen", () => {
    it.each([
        [40, 10],
        [80, 24],
        [20, 5],
        [4, 3],
    ])("is exactly %i by %i, with the cursor on it", (columns, rows) => {
        const conversation = new Conversation("s");
        const composer = new Composer();

        conversation.settings = [
            { category: "model", choices: [{ name: "A very long model name | context 1%", value: "m" }], current: "m", id: "model", name: "Model" },
        ];
        conversation.usage = { size: 100, used: 90 };
        say(conversation, "\u{4F60}\u{597D} ".repeat(100));
        composer.insert("some words\n".repeat(8));

        for (const panel of [
            undefined,
            new Panel({ canStop: true, empty: "none", enter: "use", title: "Title" }, [
                { detail: "(running)", name: "\u{1B}[2Jnpm run dev ".repeat(9), value: "p1" },
            ]),
        ]) {
            const frame = viewFrame(
                {
                    branch: "feat/\u{202E}x",
                    composer,
                    conversation,
                    folder: "~/a/long/folder",
                    message: { role: "good", text: "Ready. /help lists commands and keys" },
                    panel,
                    queue: ["one", "two", "three", "four"],
                    transcript: options(),
                    view: new TranscriptView(),
                },
                columns,
                rows,
            );

            expect(frame.rows).toHaveLength(rows);
            expect(frame.cursor?.row ?? 0).toBeLessThan(rows);

            for (const row of frame.rows) {
                const text = row.map((part) => part.text).join("");

                expect(widthOf(text)).toBeLessThanOrEqual(Math.max(columns, 9));
                expect(text).not.toMatch(ACTIVE);
            }

            // A model cannot add a field of its own to the status line.
            expect((frame.rows.at(-1) ?? []).map((part) => part.text).join("")).not.toContain("| context 1%");
        }
    });
});

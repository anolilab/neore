import { describe, expect, it } from "vitest";

import { Redactor } from "../transcript";
import { Composer } from "./composer";
import { Conversation, MAX_BLOCK_TEXT, MAX_BLOCKS, MAX_SESSION_TEXT } from "./conversation";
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
        expect(view.window(conversation.blocks, 40, 5, options()).below).toBeGreaterThan(0);
        // Another width lays everything out anew: the same message stays at the top.
        expect(first(12)).toContain(place.slice(0, 9));
        view.scroll(conversation.blocks, 1000, 40, 5, options());
        expect(view.window(conversation.blocks, 40, 5, options()).below).toBe(0);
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

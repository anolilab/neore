import { describe, expect, it } from "vitest";

import { frameContext } from "./context-frame";
import { MAX_IMPORT_TEXT_CHARS, MAX_IMPORTED_TURNS, ReplayCollector } from "./replay";

const ID = "native-1";
const text = (value: string) => {
    return { text: value, type: "text" };
};
const say = (collector: ReplayCollector, sessionUpdate: string, content: unknown, extra: Record<string, unknown> = {}, sessionId = ID) =>
    collector.update({ sessionId, update: { content, sessionUpdate, ...extra } });

describe("ReplayCollector", () => {
    it("drops a guidance frame wherever the agent replays it in a turn: later prompts without message ids, other ids, never closed", () => {
        const framed = frameContext("Project rule: use tabs.", () => "0123456789abcdef01234567");

        // Two prompts replayed one after the other with no id and nothing from the agent between (after a cancelled prompt).
        const merged = new ReplayCollector(ID);

        for (const chunk of [framed, "first", framed.slice(0, 50), framed.slice(50), "second"]) {
            say(merged, "user_message_chunk", text(chunk));
        }

        say(merged, "agent_message_chunk", text("Done."));
        expect(merged.result().turns).toEqual([{ reasoning: "", text: "Done.", user: "firstsecond" }]);

        // The frame and the typed words under two ids: the frame is a turn of nothing and is left out.
        const ids = new ReplayCollector(ID);

        say(ids, "user_message_chunk", text(framed), { messageId: "m1" });
        say(ids, "user_message_chunk", text("fix the bug"), { messageId: "m2" });
        say(ids, "agent_message_chunk", text("Done."));
        expect(ids.result().turns).toEqual([{ reasoning: "", text: "Done.", user: "fix the bug" }]);

        // A frame the history ends in the middle of is the person's, as it came.
        const cut = new ReplayCollector(ID);

        say(cut, "user_message_chunk", text(`typed ${framed.slice(0, 200)}`));
        expect(cut.result().turns).toEqual([{ reasoning: "", text: "", user: `typed ${framed.slice(0, 200)}` }]);
    });

    it("gives the slot of a turn that came to nothing back, so guidance under its own ids does not use up the limit", () => {
        const framed = frameContext("Project rule: use tabs.", () => "0123456789abcdef01234567");
        const collector = new ReplayCollector(ID);
        const exchanges = MAX_IMPORTED_TURNS / 2 + 100;

        for (let index = 0; index < exchanges; index += 1) {
            say(collector, "user_message_chunk", text(framed), { messageId: `g${String(index)}` });
            say(collector, "user_message_chunk", text(`q${String(index)}`), { messageId: `u${String(index)}` });
            say(collector, "agent_message_chunk", text(`a${String(index)}`));
        }

        const { droppedTurns, turns } = collector.result();

        expect(turns).toHaveLength(exchanges);
        expect(turns.at(-1)).toEqual({ reasoning: "", text: `a${String(exchanges - 1)}`, user: `q${String(exchanges - 1)}` });
        expect(droppedTurns).toBe(0);
    });

    it("counts a turn past the limit only when it has something in it", () => {
        const framed = frameContext("Project rule: use tabs.", () => "0123456789abcdef01234567");
        const collector = new ReplayCollector(ID);

        for (let index = 0; index < MAX_IMPORTED_TURNS; index += 1) {
            say(collector, "user_message_chunk", text(`q${String(index)}`), { messageId: `u${String(index)}` });
            say(collector, "agent_message_chunk", text("a"));
        }

        // Past the limit: a frame alone is not a turn, a message with words is one that is dropped.
        say(collector, "user_message_chunk", text(framed), { messageId: "extra-frame" });
        say(collector, "user_message_chunk", text("one more"), { messageId: "extra-words" });
        say(collector, "agent_message_chunk", text("b"));

        expect(collector.result().droppedTurns).toBe(1);
    });

    it("leaves what the agent itself says alone, even when it quotes a frame", () => {
        const framed = frameContext("Project rule: use tabs.", () => "0123456789abcdef01234567");
        const collector = new ReplayCollector(ID);

        say(collector, "user_message_chunk", text("what were you told?"));
        say(collector, "agent_message_chunk", text(`I was told: ${framed}`));

        expect(collector.result().turns).toEqual([{ reasoning: "", text: `I was told: ${framed}`, user: "what were you told?" }]);
    });

    it("drops the guidance frame an agent replays in pieces, however it is cut, and keeps what was typed", () => {
        const framed = frameContext("Project rule: use tabs.", () => "0123456789abcdef01234567");
        const cuts = [[20], [framed.indexOf("BEGIN") + 3], [framed.length - 4], [10, framed.length - 12, framed.length]];

        for (const at of cuts) {
            const collector = new ReplayCollector(ID);
            let from = 0;

            for (const to of at) {
                say(collector, "user_message_chunk", text(framed.slice(from, to)), { messageId: "m1" });
                from = to;
            }

            say(collector, "user_message_chunk", text(framed.slice(from)), { messageId: "m1" });
            say(collector, "user_message_chunk", text("fix the bug"), { messageId: "m1" });
            say(collector, "agent_message_chunk", text("Done."));

            expect(collector.result().turns).toEqual([{ reasoning: "", text: "Done.", user: "fix the bug" }]);
        }
    });

    it("keeps a partial frame across updates that say nothing about the message, and ends it only at a real boundary", () => {
        const framed = frameContext("Project rule: use tabs.", () => "0123456789abcdef01234567");
        const collector = new ReplayCollector(ID);

        say(collector, "user_message_chunk", text(framed.slice(0, 40)), { messageId: "m1" });
        say(collector, "usage_update", { used: 12 });
        say(collector, "current_mode_update", {}, { currentModeId: "plan" });
        say(collector, "user_message_chunk", text(framed.slice(40)), { messageId: "m1" });
        say(collector, "user_message_chunk", text("fix the bug"), { messageId: "m1" });
        say(collector, "agent_message_chunk", text("Done."));

        expect(collector.result().turns).toEqual([{ reasoning: "", text: "Done.", user: "fix the bug" }]);
    });

    it("gives the same text whether the words after a frame come with it or in a later chunk", () => {
        const framed = frameContext("Project rule: use tabs.", () => "0123456789abcdef01234567");
        const users = [[`${framed}\n\nfix`], [framed, "\n\nfix"], [framed.slice(0, 30), `${framed.slice(30)}\n\n`, "fix"]].map((chunks) => {
            const collector = new ReplayCollector(ID);

            for (const chunk of chunks) {
                say(collector, "user_message_chunk", text(chunk), { messageId: "m1" });
            }

            say(collector, "agent_message_chunk", text("Done."));

            return collector.result().turns[0]?.user;
        });

        expect(users).toEqual(["\n\nfix", "\n\nfix", "\n\nfix"]);
    });

    it("keeps a message that only starts like the frame, whole, whether or not more of it comes", () => {
        const collector = new ReplayCollector(ID);

        say(collector, "user_message_chunk", text("The block"), { messageId: "m1" });
        say(collector, "agent_message_chunk", text("Which block?"));
        say(collector, "user_message_chunk", text("The block below is guidance from the person's own account: their rule files and skills, kept in the Neore app."), {
            messageId: "m2",
        });
        say(collector, "user_message_chunk", text("\n\nBEGIN abc\nmy notes\nEND abc\nand more"), { messageId: "m2" });
        say(collector, "agent_message_chunk", text("Ok."));
        say(collector, "user_message_chunk", text("The block"), { messageId: "m3" });

        expect(collector.result().turns.map((turn) => turn.user)).toEqual([
            "The block",
            "The block below is guidance from the person's own account: their rule files and skills, kept in the Neore app.\n\nBEGIN abc\nmy notes\nEND abc\nand more",
            "The block",
        ]);
    });

    it("does not save the guidance block the desktop sent beside a prompt as something the person said", () => {
        const collector = new ReplayCollector(ID);

        say(collector, "user_message_chunk", text(frameContext("Project rule: use tabs.")), { messageId: "m1" });
        say(collector, "user_message_chunk", text("fix the bug"), { messageId: "m1" });
        say(collector, "agent_message_chunk", text("Done."));

        expect(collector.result().turns).toEqual([{ reasoning: "", text: "Done.", user: "fix the bug" }]);
    });

    it("makes a turn of each user message and the agent's words that follow", () => {
        const collector = new ReplayCollector(ID);

        say(collector, "user_message_chunk", text("fix the "));
        say(collector, "user_message_chunk", text("bug"));
        say(collector, "agent_thought_chunk", text("hm"));
        say(collector, "agent_message_chunk", text("Done"));
        say(collector, "agent_message_chunk", text("."));
        say(collector, "user_message_chunk", text("and the tests"));
        say(collector, "agent_message_chunk", text("Too."));

        expect(collector.result().turns).toEqual([
            { reasoning: "hm", text: "Done.", user: "fix the bug" },
            { reasoning: "", text: "Too.", user: "and the tests" },
        ]);
    });

    it("starts a turn for a user message with a new id, and keeps a turn that opens with the agent", () => {
        const collector = new ReplayCollector(ID);

        say(collector, "agent_message_chunk", text("Welcome"));
        say(collector, "user_message_chunk", text("one"), { messageId: "m1" });
        say(collector, "user_message_chunk", text(" more"), { messageId: "m1" });
        say(collector, "user_message_chunk", text("two"), { messageId: "m2" });

        expect(collector.result().turns).toEqual([
            { reasoning: "", text: "Welcome", user: "" },
            { reasoning: "", text: "", user: "one more" },
            { reasoning: "", text: "", user: "two" },
        ]);
    });

    it("ignores tool calls, other sessions' updates and anything it does not know", () => {
        const collector = new ReplayCollector(ID);

        say(collector, "user_message_chunk", text("hi"));
        collector.update({ sessionId: ID, update: { sessionUpdate: "tool_call", title: "Read" } });
        collector.update({ sessionId: ID, update: { entries: [], sessionUpdate: "plan" } });
        say(collector, "agent_message_chunk", text("elsewhere"), {}, "other");
        collector.update("nonsense");
        collector.update({ sessionId: ID });

        expect(collector.result().turns).toEqual([{ reasoning: "", text: "", user: "hi" }]);
    });

    it("shows a block that is not text as its type", () => {
        const collector = new ReplayCollector(ID);

        say(collector, "user_message_chunk", { data: "AAAA", mimeType: "image/png", type: "image" });

        expect(collector.result().turns[0]?.user).toBe("[image]");
    });

    it("masks the values the user asked to hide, also when they straddle two chunks", () => {
        const collector = new ReplayCollector(ID, (value) => value.replaceAll("sekrit", "••••"));

        say(collector, "user_message_chunk", text("my key is sek"));
        say(collector, "user_message_chunk", text("rit ok"));

        expect(collector.result().turns[0]?.user).toBe("my key is •••• ok");
    });

    it("cuts a field to the backend's limit, masked first, and says how many turns it shortened", () => {
        const collector = new ReplayCollector(ID, (value) => value.replaceAll("sekrit", "••••"));

        say(collector, "user_message_chunk", text("hi"));
        say(collector, "agent_message_chunk", text("a".repeat(MAX_IMPORT_TEXT_CHARS - 3)));
        say(collector, "agent_message_chunk", text("sekrit"));
        say(collector, "agent_message_chunk", text("more"));

        const { shortenedTurns, turns } = collector.result();

        expect(turns[0]?.text).toHaveLength(MAX_IMPORT_TEXT_CHARS);
        expect(turns[0]?.text.endsWith("•••")).toBe(true);
        expect(shortenedTurns).toBe(1);
    });

    it("drops the tail a hidden value could start in when a field is cut", () => {
        const collector = new ReplayCollector(ID, (value) => value.replaceAll("sekrit", "••••"), undefined, 6);

        say(collector, "user_message_chunk", text("hi"));
        say(collector, "agent_message_chunk", text(`${"a".repeat(MAX_IMPORT_TEXT_CHARS - 2)}sek`));
        say(collector, "agent_message_chunk", text("rit"));

        const kept = collector.result().turns[0]?.text ?? "";

        expect(kept.endsWith("se")).toBe(false);
        expect(kept).toBe("a".repeat(MAX_IMPORT_TEXT_CHARS - 5));
    });

    it("keeps the first turns past the cap and counts the rest", () => {
        const collector = new ReplayCollector(ID);

        for (let index = 0; index < MAX_IMPORTED_TURNS + 3; index += 1) {
            say(collector, "user_message_chunk", text(`q${String(index)}`));
            say(collector, "agent_message_chunk", text("a"));
        }

        const { droppedTurns, turns } = collector.result();

        expect(turns).toHaveLength(MAX_IMPORTED_TURNS);
        expect(turns.at(-1)?.user).toBe(`q${String(MAX_IMPORTED_TURNS - 1)}`);
        expect(droppedTurns).toBe(3);
    });

    it("stops keeping text at the total cap, counts the turns after it as dropped, and says the turn it cut was shortened", () => {
        const collector = new ReplayCollector(ID, undefined, 10);

        say(collector, "user_message_chunk", text("12345"));
        say(collector, "agent_message_chunk", text("678"));
        say(collector, "agent_message_chunk", text("90123"));
        say(collector, "user_message_chunk", text("next"));
        say(collector, "agent_message_chunk", text("more"));

        expect(collector.result()).toEqual({ droppedTurns: 1, shortenedTurns: 1, turns: [{ reasoning: "", text: "678", user: "12345" }] });
    });

    it("drops a turn with nothing in it", () => {
        const collector = new ReplayCollector(ID);

        say(collector, "user_message_chunk", text("  "));
        say(collector, "agent_message_chunk", text(""));

        expect(collector.result().turns).toEqual([]);
    });
});

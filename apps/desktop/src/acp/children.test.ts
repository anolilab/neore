/**
 * The ledger of an agent's own children (`children.ts`, acp-agent-host.md §4.7): ownership by the spawn call,
 * a byte-budgeted buffer for events that arrive before their card, and a card that ends once.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { childEventOf, childParentOf, toolIdOf } from "./child-updates";
import type { ChildEvent, ChildInput } from "./children";
import { ChildLedger } from "./children";
import { noteSleep } from "./turn-clock";

const rig = (options: { budgetBytes?: number; scrub?: (text: string) => string; secretLength?: number } = {}) => {
    const emitted: [string, ChildEvent][] = [];
    const logs: string[] = [];
    const ledger = new ChildLedger({
        budgetBytes: options.budgetBytes,
        emit: (spawnId, event) => {
            emitted.push([spawnId, event]);
        },
        log: (message) => {
            logs.push(message);
        },
        scrub: options.scrub ?? ((text) => text),
        secretLength: options.secretLength ?? 0,
    });

    return { emitted, ledger, logs };
};

const text = (value: string): Extract<ChildInput, { kind: "text" }> => {
    return { kind: "text", text: value };
};

describe("a child's events", () => {
    it("are shown at once when their spawn call is already there", () => {
        const { emitted, ledger } = rig();

        ledger.spawn("task1");
        ledger.receive("task1", text("looking"));

        expect(emitted).toEqual([["task1", text("looking")]]);
    });

    it("that arrive before the spawn call are shown after it appears, in order, once", () => {
        const { emitted, ledger } = rig();

        ledger.receive("task1", text("a"));
        ledger.receive("task1", { id: "c1", kind: "tool", status: "pending", title: "Read", toolKind: "read" });
        ledger.receive("task1", text("b"));
        expect(emitted).toEqual([]);

        ledger.spawn("task1");
        ledger.spawn("task1");
        ledger.receive("task1", text("c"));

        expect(emitted.map(([, event]) => event.kind)).toEqual(["text", "tool", "text", "text"]);
        expect(emitted.filter(([, event]) => event.kind === "text").map(([, event]) => (event as { text: string }).text)).toEqual(["a", "b", "c"]);
    });

    it("never make a card of their own: a child that names a call that never appears shows nothing", () => {
        const { emitted, ledger, logs } = rig();

        ledger.receive("ghost", text("hello"));
        ledger.discardUnclaimed();

        expect(emitted).toEqual([]);
        expect(logs.join("\n")).toContain("1 child events never met their parent");

        // A spawn that comes afterwards finds nothing left to show.
        ledger.spawn("ghost");
        expect(emitted).toEqual([]);
    });

    it("keep to one parent each: one spawn call's events do not reach another's card", () => {
        const { emitted, ledger } = rig();

        ledger.receive("a", text("for a"));
        ledger.receive("b", text("for b"));
        ledger.spawn("b");

        expect(emitted).toEqual([["b", text("for b")]]);
    });
});

describe("the buffer for events that arrive early", () => {
    it("drops what passes its byte budget, logs it, and stores none of it", () => {
        const one = JSON.stringify(text("x".repeat(100))).length;
        const { emitted, ledger, logs } = rig({ budgetBytes: one * 2 });

        ledger.receive("task1", text("x".repeat(100)));
        ledger.receive("task1", text("x".repeat(100)));
        ledger.receive("task1", text("y".repeat(100)));
        ledger.spawn("task1");

        expect(emitted.map(([, event]) => (event as { text: string }).text[0])).toEqual(["x", "x"]);
        expect(ledger.stats()).toEqual({ dropped: 1, peakBytes: one * 2 });
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain("passed the");
    });

    it("gives its room back once the card appears", () => {
        const one = JSON.stringify(text("x".repeat(100))).length;
        const { emitted, ledger } = rig({ budgetBytes: one });

        ledger.receive("a", text("x".repeat(100)));
        ledger.spawn("a");
        ledger.receive("b", text("x".repeat(100)));
        ledger.spawn("b");

        expect(emitted).toHaveLength(2);
        expect(ledger.stats().dropped).toBe(0);
    });

    it("measures the most it ever held, for the budget to be set from", () => {
        const { ledger } = rig();

        ledger.receive("a", text("x".repeat(1000)));
        ledger.spawn("a");
        ledger.receive("b", text("y"));

        expect(ledger.stats().peakBytes).toBeGreaterThanOrEqual(1000);
        expect(ledger.stats().dropped).toBe(0);
    });
});

describe("a card ending", () => {
    it("ends once: a second terminal event is ignored, and anything after it is told only as heard", () => {
        const { emitted, ledger } = rig();

        ledger.spawn("task1");
        ledger.receive("task1", text("working"));
        ledger.settle("task1", "completed");
        ledger.settle("task1", "failed");
        ledger.endAll("cancelled");
        ledger.receive("task1", text("late"));

        expect(emitted.map(([, event]) => event.kind)).toEqual(["text", "end", "resumed"]);
        expect(emitted[1]?.[1]).toEqual({ durationMs: expect.any(Number), kind: "end", status: "completed" });
    });

    it("keeps a completion's full text when the child streamed none, and drops it after streamed text", () => {
        const silent = rig();

        silent.ledger.spawn("t");
        silent.ledger.receive("t", { id: "c1", kind: "tool", status: "completed", title: "Read", toolKind: "read" });
        silent.ledger.settle("t", "completed", "All done: two files changed.");
        expect(silent.emitted.at(-1)?.[1]).toEqual({ durationMs: expect.any(Number), kind: "end", status: "completed", text: "All done: two files changed." });

        const talkative = rig();

        talkative.ledger.spawn("t");
        talkative.ledger.receive("t", text("All done: two files changed."));
        talkative.ledger.settle("t", "completed", "All done: two files changed.");
        expect(talkative.emitted.at(-1)?.[1]).toEqual({ durationMs: expect.any(Number), kind: "end", status: "completed" });
    });

    it("is not made for a spawn call whose child never said anything", () => {
        const { emitted, ledger } = rig();

        ledger.spawn("task1");
        ledger.settle("task1", "completed", "done");
        ledger.endAll("failed");

        expect(emitted).toEqual([]);
    });

    it("ends every open card when the turn is cancelled", () => {
        const { emitted, ledger } = rig();

        ledger.spawn("a");
        ledger.spawn("b");
        ledger.receive("a", text("x"));
        ledger.receive("b", text("y"));
        ledger.settle("a", "completed");
        ledger.endAll("cancelled");

        expect(emitted.filter(([, event]) => event.kind === "end").map(([spawnId, event]) => [spawnId, (event as { status: string }).status])).toEqual([
            ["a", "completed"],
            ["b", "cancelled"],
        ]);
    });
});

describe("the cards a session keeps", () => {
    it("drops those whose child never spoke when the turn ends, and keeps the ones that did", () => {
        const { emitted, ledger } = rig();

        ledger.spawn("quiet");
        ledger.spawn("spoke");
        ledger.receive("spoke", text("hi"));
        ledger.discardUnclaimed();

        // The quiet card is gone: an event for it now waits for a spawn call, as for any call that has not appeared.
        ledger.receive("quiet", text("late"));
        ledger.receive("spoke", text("again"));

        expect(emitted.map(([spawnId]) => spawnId)).toEqual(["spoke", "spoke"]);
    });

    it("lets an ended card go of its text, and still shows none of what comes after it", () => {
        const { emitted, ledger } = rig();

        ledger.spawn("a");
        ledger.receive("a", text("x".repeat(1000)));
        ledger.settle("a", "completed");
        ledger.receive("a", text("late"));
        ledger.settle("a", "failed");

        expect(emitted.map(([, event]) => event.kind)).toEqual(["text", "end", "resumed"]);
        expect(JSON.stringify((ledger as unknown as { cards: Map<string, unknown> }).cards.get("a"))).toBe("{\"ended\":true,\"hasChildren\":true}");
    });
});

describe("a child's text and the user's masked values", () => {
    it("is held back until a masked value can be recognised, and released when the card ends", () => {
        const secret = "hunter22";
        const { emitted, ledger } = rig({ scrub: (value) => value.replaceAll(secret, "***"), secretLength: secret.length });

        ledger.spawn("t");
        ledger.receive("t", text("the key is hunt"));
        ledger.receive("t", text("er22 ok"));
        ledger.settle("t", "completed");

        const shown = emitted.flatMap(([, event]) => event.kind === "text" ? [event.text] : []).join("");

        expect(shown).toBe("the key is *** ok");
        expect(shown).not.toContain("hunt");
    });

    it("masks a completion's text and a child tool's title", () => {
        const secret = "hunter22";
        const { emitted, ledger } = rig({ scrub: (value) => value.replaceAll(secret, "***"), secretLength: secret.length });

        ledger.spawn("t");
        ledger.receive("t", { id: "c", kind: "tool", status: "pending", title: "curl hunter22", toolKind: "execute" });
        ledger.settle("t", "completed", "used hunter22");

        expect(JSON.stringify(emitted)).not.toContain(secret);
    });
});

describe("a child's tool call", () => {
    it("keeps its status, title and kind when a later update carries only some of them", () => {
        const { emitted, ledger } = rig();
        const update = (fields: Record<string, unknown>) => childEventOf({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", ...fields }, (value) => value) as ChildInput;

        ledger.spawn("task1");
        ledger.receive("task1", update({ kind: "read", status: "in_progress", title: "Read a.ts" }));
        ledger.receive("task1", update({ content: [] }));
        ledger.receive("task1", update({ status: "completed" }));

        expect(emitted.map(([, event]) => event)).toEqual([
            { id: "tool-1", kind: "tool", status: "in_progress", title: "Read a.ts", toolKind: "read" },
            { id: "tool-1", kind: "tool", status: "in_progress", title: "Read a.ts", toolKind: "read" },
            { id: "tool-1", kind: "tool", status: "completed", title: "Read a.ts", toolKind: "read" },
        ]);
    });

    it("starts as pending, titled by its id, when the first thing heard of it says nothing more", () => {
        const { emitted, ledger } = rig();

        ledger.spawn("task1");
        ledger.receive("task1", { id: "tool-2", kind: "tool" });

        expect(emitted[0]?.[1]).toEqual({ id: "tool-2", kind: "tool", status: "pending", title: "tool-2", toolKind: "other" });
    });
});

describe("a long tool call id", () => {
    it("is cut the same way for the spawn call and for the parent stamp of its children", () => {
        const id = "toolu_".repeat(60);

        expect(childParentOf({ _meta: { claudeCode: { parentToolUseId: id } } })).toBe(toolIdOf(id));
        expect(toolIdOf(id)).toHaveLength(128);
    });
});

describe("a child's time", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    const timeOf = (run: (ledger: ChildLedger) => void): unknown => {
        vi.useFakeTimers({ toFake: ["Date", "performance"] });

        const { emitted, ledger } = rig();

        run(ledger);

        const end = emitted.map(([, event]) => event).find((event) => event.kind === "end");

        return end?.kind === "end" ? end.durationMs : "no end";
    };

    it("runs from its spawn call to that call's end", () => {
        expect(timeOf((ledger) => {
            ledger.spawn("a");
            vi.advanceTimersByTime(40_000);
            ledger.receive("a", text("x"));
            vi.advanceTimersByTime(18_000);
            ledger.settle("a", "completed");
        })).toBe(58_000);
    });

    it("is not told where the computer slept, where the child spoke before its call, or where the ledger closed the card", () => {
        expect(timeOf((ledger) => {
            ledger.spawn("a");
            ledger.receive("a", text("x"));
            noteSleep();
            ledger.settle("a", "completed");
        })).toBeUndefined();
        expect(timeOf((ledger) => {
            ledger.receive("a", text("x"));
            ledger.spawn("a");
            ledger.settle("a", "completed");
        })).toBeUndefined();
        // A Stop's end is told, with no time.
        expect(timeOf((ledger) => {
            ledger.spawn("a");
            ledger.receive("a", text("x"));
            ledger.endAll("cancelled");
        })).toBeUndefined();
    });
});

describe("a child the ledger closes itself", () => {
    it.each(["completed", "failed"] as const)("is told no end of at a turn that %s", (status) => {
        const { emitted, ledger } = rig();

        ledger.spawn("a");
        ledger.receive("a", text("working"));
        ledger.endAll(status);

        expect(emitted).toEqual([["a", text("working")]]);
    });
});

describe("a child heard after the end of its call", () => {
    it("is a loss of that turn's, and of no later one", () => {
        const within = rig();

        within.ledger.spawn("a");
        within.ledger.receive("a", text("x"));
        within.ledger.settle("a", "completed");
        within.ledger.receive("a", text("more"));
        within.ledger.receive("a", text("and more"));

        expect(within.ledger.takeLost()).toBe(true);
        // Told once, with none of its words.
        expect(within.emitted.map(([, event]) => event.kind)).toEqual(["text", "end", "resumed"]);

        const later = rig();

        later.ledger.spawn("a");
        later.ledger.receive("a", text("x"));
        later.ledger.settle("a", "completed");
        later.ledger.discardUnclaimed();
        later.ledger.receive("a", text("more"));

        expect(later.ledger.takeLost()).toBe(false);
        expect(later.emitted.map(([, event]) => event.kind)).toEqual(["text", "end"]);
    });
});

describe("output no turn would show, past the buffer", () => {
    it("is no loss: not a child's child's, nor a call's of an earlier turn", () => {
        const nested = rig({ budgetBytes: 100 });

        nested.ledger.spawn("a");
        nested.ledger.receive("a", { id: "inner", kind: "tool", status: "pending", title: "Task", toolKind: "think" });
        nested.ledger.receive("inner", text("x".repeat(200)));
        nested.ledger.discardUnclaimed();

        expect(nested.ledger.takeLost()).toBe(false);

        const earlier = new ChildLedger({ budgetBytes: 1, emit: () => {}, isOwnCall: (id) => id === "old", scrub: (value) => value, secretLength: 0 });

        earlier.receive("old", text("late"));
        earlier.discardUnclaimed();

        expect(earlier.takeLost()).toBe(false);
    });

    it("is no loss of the next turn's when a child's child speaks late", () => {
        const { ledger } = rig();

        ledger.spawn("a");
        ledger.receive("a", { id: "inner", kind: "tool", status: "pending", title: "Task", toolKind: "think" });
        ledger.discardUnclaimed();
        ledger.receive("inner", text("late"));
        ledger.discardUnclaimed();

        expect(ledger.takeLost()).toBe(false);
    });

    it("is a loss where the call appears after all", () => {
        const { ledger } = rig({ budgetBytes: 1 });

        ledger.receive("a", text("too big to hold"));
        ledger.spawn("a");
        ledger.discardUnclaimed();

        expect(ledger.takeLost()).toBe(true);
    });
});

describe("a child whose call returned before it said anything", () => {
    it("shows what it says, and is never told as ended", () => {
        const { emitted, ledger } = rig();

        ledger.spawn("a");
        ledger.settle("a", "completed", "launched");
        ledger.receive("a", text("still working"));
        ledger.endAll("completed");
        ledger.receive("a", text("late"));

        expect(emitted).toEqual([["a", text("still working")]]);
    });
});

describe("a lost event", () => {
    it("is told once when one passed the buffer", () => {
        const { ledger } = rig({ budgetBytes: 1 });

        ledger.receive("a", text("too big to hold"));
        ledger.discardUnclaimed();

        expect(ledger.takeLost()).toBe(true);
        expect(ledger.takeLost()).toBe(false);
    });

    it("is told when events never met their call, and not for a child's child or for a call of an earlier turn", () => {
        const unknown = rig();

        unknown.ledger.receive("ghost", text("x"));
        unknown.ledger.discardUnclaimed();

        expect(unknown.ledger.takeLost()).toBe(true);

        const nested = rig();

        nested.ledger.spawn("a");
        nested.ledger.receive("a", { id: "inner", kind: "tool", status: "pending", title: "Task", toolKind: "think" });
        nested.ledger.receive("inner", text("from a child's child"));
        nested.ledger.discardUnclaimed();

        expect(nested.ledger.takeLost()).toBe(false);

        const earlier = new ChildLedger({ emit: () => {}, isOwnCall: (id) => id === "old", scrub: (value) => value, secretLength: 0 });

        earlier.receive("old", text("late"));
        earlier.discardUnclaimed();

        expect(earlier.takeLost()).toBe(false);
    });
});

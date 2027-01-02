import { describe, expect, it } from "vitest";

import { type CheckCalls, noteCheckCall } from "./reply-check";
import { hostStepsOf, readHostSteps } from "./reply-steps";

const tool = (id: string, toolKind: string, status = "completed", title = "SECRET-TITLE /home/me/notes.txt") => {
    return { id, kind: "tool" as const, status: status as "completed", title, toolKind };
};

const callsOf = (...events: unknown[]): CheckCalls => {
    const calls: CheckCalls = new Map();

    for (const [seq, event] of events.entries()) {
        noteCheckCall(calls, seq, event as never);
    }

    return calls;
};

describe("the steps of a coding agent's turn", () => {
    it("counts under a kind only calls that completed, and the others by how they ended, once each", () => {
        const calls = callsOf(
            tool("a", "read", "in_progress"),
            tool("a", "read"),
            tool("b", "read"),
            tool("c", "execute", "failed"),
            tool("d", "execute", "declined"),
            tool("e", "edit", "cancelled"),
            tool("f", "SECRET-KIND rm -rf /home/me"),
            tool("g", "switch_mode"),
            tool("h", "other"),
        );
        const steps = hostStepsOf(calls, 73_400.6);

        // One failed command, one declined, one cancelled edit: none of them ran to its end, so none reads as done.
        expect(steps).toEqual({ declined: 1, durationMs: 73_401, failed: 1, kinds: { other: 3, read: 2 }, unfinished: 1 });
        expect(JSON.stringify(steps)).not.toContain("SECRET");
        expect(JSON.stringify(steps)).not.toContain("notes.txt");
    });

    it("leaves out what the agent's own sub-agents did: the call that started one is the turn's step", () => {
        const calls = callsOf(tool("spawn", "think"), { ...tool("inner", "execute", "failed"), kind: "child_tool", spawnId: "spawn" });

        expect(hostStepsOf(calls, 1000)).toEqual({ declined: 0, durationMs: 1000, failed: 0, kinds: { think: 1 }, unfinished: 0 });
    });

    it("counts a turn of which nothing completed, and one whose length is not known", () => {
        const calls = callsOf(tool("a", "delete", "declined"), tool("b", "execute", "pending"), tool("c", "execute", "in_progress"));

        expect(hostStepsOf(calls, undefined)).toStrictEqual({ declined: 1, failed: 0, kinds: {}, unfinished: 2 });
        expect(readHostSteps({ neore: { hostSteps: hostStepsOf(calls, undefined) } })).toStrictEqual({ declined: 1, failed: 0, kinds: {}, unfinished: 2 });
    });

    it("says nothing of a turn with no call, or whose calls are not known", () => {
        expect(hostStepsOf(callsOf(), 1000)).toBeUndefined();
        expect(hostStepsOf(undefined, 1000)).toBeUndefined();
    });

    it("reads back only its own shape, and only its own keys", () => {
        const stored = (hostSteps: unknown) => readHostSteps({ neore: { hostSteps } });

        const counts = { declined: 0, durationMs: 5, failed: 1, unfinished: 0 };

        expect(stored({ ...counts, kinds: { read: 2, "rm -rf": 4 }, titles: ["cat secrets"] })).toEqual({ ...counts, kinds: { read: 2 } });

        const none = { declined: 0, durationMs: 5, failed: 0, unfinished: 0 };

        for (const broken of [
            undefined,
            "12 steps",
            { ...none, kinds: {} },
            { ...none, kinds: { read: "two" } },
            { ...none, kinds: { read: -1 } },
            { ...none, durationMs: -5, kinds: { read: 1 } },
            { ...none, failed: "1", kinds: { read: 1 } },
            { ...none, kinds: null },
            { durationMs: 5, failed: 0, kinds: { read: 1 } },
        ]) {
            expect(stored(broken)).toBeUndefined();
        }
    });
});

import { describe, expect, it } from "vitest";

import { type CheckCalls, noteCheckCall } from "./reply-check";
import { hostStepsOf, readHostSteps, withoutHostSteps } from "./reply-steps";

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
    it("counts the turn's own calls by kind, once each, whatever the agent calls a kind or a file", () => {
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

        expect(steps).toEqual({ durationMs: 73_401, failed: 2, kinds: { edit: 1, execute: 2, other: 3, read: 2 } });
        expect(JSON.stringify(steps)).not.toContain("SECRET");
        expect(JSON.stringify(steps)).not.toContain("notes.txt");
    });

    it("leaves out what the agent's own sub-agents did: the call that started one is the turn's step", () => {
        const calls = callsOf(tool("spawn", "think"), { ...tool("inner", "execute", "failed"), kind: "child_tool", spawnId: "spawn" });

        expect(hostStepsOf(calls, 1000)).toEqual({ durationMs: 1000, failed: 0, kinds: { think: 1 } });
    });

    it("says nothing of a turn with no call, or whose calls are not known", () => {
        expect(hostStepsOf(callsOf(), 1000)).toBeUndefined();
        expect(hostStepsOf(undefined, 1000)).toBeUndefined();
    });

    it("reads back only its own shape, and only its own keys", () => {
        const stored = (hostSteps: unknown) => readHostSteps({ neore: { hostSteps } });

        expect(stored({ durationMs: 5, failed: 1, kinds: { read: 2, "rm -rf": 4 }, titles: ["cat secrets"] })).toEqual({
            durationMs: 5,
            failed: 1,
            kinds: { read: 2 },
        });

        for (const broken of [
            undefined,
            "12 steps",
            { durationMs: 5, failed: 0, kinds: {} },
            { durationMs: 5, failed: 0, kinds: { read: "two" } },
            { durationMs: 5, failed: 0, kinds: { read: -1 } },
            { durationMs: -5, failed: 0, kinds: { read: 1 } },
            { durationMs: 5, failed: 2, kinds: { read: 1 } },
            { durationMs: 5, failed: 0, kinds: null },
        ]) {
            expect(stored(broken)).toBeUndefined();
        }
    });

    it("is taken off by its key, a value that does not read included", () => {
        const kept = { neore: { billed: false } };

        expect(withoutHostSteps({ neore: { billed: false, hostSteps: "not a shape" } })).toEqual(kept);
        expect(withoutHostSteps(kept)).toBe(kept);
    });
});

import { describe, expect, it } from "vitest";

import type { NativeAgentQuota } from "@/lib/native/agent-quotas";

import { planLeftOf } from "./plan-left";

const HOUR = 60 * 60 * 1000;

const quota = (id: string, pools: NativeAgentQuota["pools"]): NativeAgentQuota => {
    return { agentKey: "claude", agentLabel: "Claude Code", at: 1, id, pools };
};

const HERE = quota('[null,"claude"]', [
    // The limit of one model, said first: never taken for the plan's.
    { id: "opus", meters: [{ id: "seven_day", usedPercent: 99 }] },
    {
        id: "plan",
        meters: [
            { id: "five_hour", usedPercent: 38 },
            { id: "seven_day", status: "exceeded" },
        ],
    },
]);
const THERE = quota('["server1","claude"]', [{ id: "plan", meters: [{ usedPercent: 10, windowMs: 5 * HOUR }] }]);

const SHELL = { deviceId: "d1", hosts: [{ connected: true, deviceId: "server1" }], platform: "linux" } as never;

describe(planLeftOf, () => {
    it("reads this computer's own report, from the plan's pool", () => {
        expect(planLeftOf([THERE, HERE], SHELL, { agentKey: "claude", deviceId: "d1" })).toStrictEqual([
            { key: "session", left: 0.62 },
            { key: "week", left: 0 },
        ]);
    });

    it("reads a server's report for a chat that runs on it, by the window's length where the meter has no name", () => {
        expect(planLeftOf([HERE, THERE], SHELL, { agentKey: "claude", deviceId: "server1" })).toStrictEqual([{ key: "session", left: 0.9 }]);
    });

    it.each([
        ["another computer", SHELL, "claude", "d2"],
        ["an app that is not paired", null, "claude", "d1"],
        ["another agent", SHELL, "codex", "d1"],
    ])("says nothing for %s", (_case, shell, agentKey, deviceId) => {
        expect(planLeftOf([HERE, THERE], shell, { agentKey, deviceId })).toStrictEqual([]);
    });

    it("never shows a single model's limit as the plan, also when it is the only one left", () => {
        const model = quota('[null,"claude"]', [{ id: "opus", meters: [{ id: "seven_day", usedPercent: 99 }] }]);

        expect(planLeftOf([model], SHELL, { agentKey: "claude", deviceId: "d1" })).toStrictEqual([]);
    });

    it("takes the one pool of an agent that names none", () => {
        const unnamed = quota('[null,"claude"]', [{ meters: [{ id: "five_hour", usedPercent: 50 }] }]);

        expect(planLeftOf([unnamed], SHELL, { agentKey: "claude", deviceId: "d1" })).toStrictEqual([{ key: "session", left: 0.5 }]);
    });

    it("leaves out a limit without a share", () => {
        const unmeasured = quota('[null,"claude"]', [{ id: "plan", meters: [{ id: "five_hour", status: "warning" }] }]);

        expect(planLeftOf([unmeasured], SHELL, { agentKey: "claude", deviceId: "d1" })).toStrictEqual([]);
    });
});

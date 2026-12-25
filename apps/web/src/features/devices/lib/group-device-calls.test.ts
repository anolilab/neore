import { describe, expect, it } from "vitest";

import { groupSignInSteps } from "./group-device-calls";

const call = (id: string, toolName: string) => {
    return { id, toolName };
};

describe(groupSignInSteps, () => {
    it("collapses a run of sign-in steps into one group and keeps every other call as a row, in order", () => {
        const calls = [call("1", "shell_run"), call("2", "acp_auth_step"), call("3", "acp_auth_step"), call("4", "acp_auth_step"), call("5", "fs_read")];

        expect(groupSignInSteps(calls)).toEqual([
            { call: calls[0], kind: "call" },
            { calls: [calls[1], calls[2], calls[3]], kind: "steps" },
            { call: calls[4], kind: "call" },
        ]);
    });

    it("keeps a single step as a row, and makes a group of each separate run", () => {
        const calls = [call("1", "acp_auth_step"), call("2", "acp_auth_start"), call("3", "acp_auth_step"), call("4", "acp_auth_step")];

        expect(groupSignInSteps(calls)).toEqual([
            { call: calls[0], kind: "call" },
            { call: calls[1], kind: "call" },
            { calls: [calls[2], calls[3]], kind: "steps" },
        ]);
    });

    it("loses no call and has no group for an empty list", () => {
        const calls = Array.from({ length: 30 }, (_, index) => call(String(index), "acp_auth_step"));
        const [group] = groupSignInSteps(calls);

        expect(group).toEqual({ calls, kind: "steps" });
        expect(groupSignInSteps([])).toEqual([]);
    });
});

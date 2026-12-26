import { describe, expect, it } from "vitest";

import { isUnreceived } from "./unreceived-prompt";

describe(isUnreceived, () => {
    it.each([
        // The computer never took the prompt: however the turn ended, the agent has not seen it.
        ["accepted", "interrupted", true],
        ["accepted", "timeout", true],
        ["accepted", "failed", true],
        ["accepted", "stopped", true],
        // The computer had it and no word of the agent came before the cut.
        ["received", "interrupted", true],
        ["received", "timeout", true],
        // The agent's own failure, and a Stop of a prompt the computer had taken.
        ["received", "failed", false],
        ["received", "stopped", false],
        // The agent was at work on it.
        ["running", "interrupted", false],
        ["running", "timeout", false],
        ["accepted", "finished", false],
    ] as const)("a prompt %s when its turn ended %s: %s", (hostState, reason, expected) => {
        expect(isUnreceived(hostState, reason)).toBe(expected);
    });
});

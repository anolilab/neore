import { describe, expect, it } from "vitest";

import { agentFill } from "./agent-fill";

describe("agentFill", () => {
    it.each([
        ["claude", "Claude Code", "bg-chart-2"],
        ["codex-acp", "Work account", "bg-chart-1"],
        ["my-agent", "Gemini CLI", "bg-chart-3"],
        ["my-agent", "My own agent", undefined],
    ])("gives %s (%s) the colour of its maker", (key, label, fill) => {
        expect(agentFill({ key, label })).toBe(fill);
    });
});

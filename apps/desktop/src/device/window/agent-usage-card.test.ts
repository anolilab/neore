import { expect, it } from "vitest";

import type { AgentUsageView } from "../../agent-usage/sender";
import { agentUsageStatus } from "./agent-usage-card";

const FIRST = { source: "claude_codex", unreadFiles: 0, unreadLines: 0 } as const;
const VIEW: AgentUsageView = { isDeleting: false, isOn: true, isRunning: false, sources: [FIRST] };
const said = (view: Partial<AgentUsageView>): string[] => agentUsageStatus({ ...VIEW, ...view }, () => "today");

it("says nothing while it is off and nothing is owed", () => {
    expect(said({ isOn: false, sources: [] })).toEqual([]);
});

it("says that a deletion is not confirmed yet, also while it is off", () => {
    expect(said({ isDeleting: true, isOn: false, sources: [] })).toEqual([expect.stringContaining("is being deleted")]);
    expect(said({ isDeleting: true })).toEqual([expect.stringContaining("is being deleted"), "Claude Code and Codex: nothing was sent yet."]);
});

it("says of each agent when it was sent, what went wrong and how much could not be read", () => {
    expect(said({ sources: [{ ...FIRST, sentAt: 1 }, { sentAt: 1, source: "pi", trouble: "send", unreadFiles: 1, unreadLines: 1200 }] })).toEqual([
        "Claude Code and Codex: last sent today.",
        "Pi: last sent today. The numbers could not be sent. Neore tries again by itself. 1 file and 1,200 lines of the logs could not be read, so the numbers may be too low.",
    ]);
});

it("says that nothing new was sent when a database could not be read", () => {
    expect(said({ sources: [{ sentAt: 1, source: "opencode", trouble: "unread", unreadFiles: 1, unreadLines: 0 }] })).toEqual([
        "OpenCode: last sent today. Its database could not be read, so nothing new was sent. It may be of a version Neore does not know yet. Neore tries again by itself. 1 file and 0 lines of the logs could not be read, so the numbers may be too low.",
    ]);
});

it("says that nothing is read while no agent is ticked", () => {
    expect(said({ sources: [] })).toEqual(["No agent is ticked, so nothing is read."]);
});

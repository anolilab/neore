import { expect, it } from "vitest";

import type { AgentUsageView } from "../../agent-usage/sender";
import { agentUsageStatus } from "./agent-usage-card";

const VIEW: AgentUsageView = { isDeleting: false, isOn: true, isRunning: false, unreadFiles: 0, unreadLines: 0 };
const said = (view: Partial<AgentUsageView>): string => agentUsageStatus({ ...VIEW, ...view }, () => "today");

it("says nothing while it is off and nothing is owed", () => {
    expect(said({ isOn: false, sentAt: 1, unreadFiles: 3 })).toBe("");
});

it("says that a deletion is not confirmed yet, also while it is off", () => {
    expect(said({ isDeleting: true, isOn: false })).toContain("is being deleted");
    expect(said({ isDeleting: true })).toContain("Nothing was sent yet.");
});

it("says when it was sent, what went wrong and how much could not be read", () => {
    expect(said({ sentAt: 1, trouble: "send", unreadFiles: 1, unreadLines: 1200 })).toBe(
        "Last sent: today. The numbers could not be sent. Neore tries again by itself. 1 file and 1,200 lines of the logs could not be read, so the numbers may be too low.",
    );
});

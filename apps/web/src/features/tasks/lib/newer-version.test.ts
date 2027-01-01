import { describe, expect, it } from "vitest";

import { withOwnChanges } from "./newer-version";
import { getTaskFormDefaults } from "./task-board";

const opened = { ...getTaskFormDefaults(null, "Europe/Berlin"), cronExpression: "0 9 * * *", model: "one", title: "Report" };

describe(withOwnChanges, () => {
    it("takes the newer value of every field the person left alone, and of one they set back", () => {
        const newer = { ...opened, instructions: "Newer", title: "Newer title" };

        expect(withOwnChanges(newer, opened, { ...opened, successCriteria: "Mine" })).toStrictEqual({ ...newer, successCriteria: "Mine" });
    });

    it("keeps fields together that only mean something together", () => {
        const newer = { ...opened, model: "two", reasoningEffort: 75, timezone: "Asia/Tokyo" };
        const own = { ...opened, cronExpression: "0 7 * * *", reasoningEffort: 25 };

        expect(withOwnChanges(newer, opened, own)).toMatchObject({ cronExpression: "0 7 * * *", model: "one", reasoningEffort: 25, timezone: "Europe/Berlin" });
    });

    it("never puts a task on another computer than the person chose, nor on one with the agent of the newer version", () => {
        const computer = { agentKey: "claude", deviceId: "d1", folderId: "f1" };
        const onComputer = { ...opened, assignee: "computer" as const, computer };
        const newer = { ...onComputer, computer: { ...computer, deviceId: "d2" } };

        expect(withOwnChanges(newer, onComputer, { ...onComputer, assignee: "chat" })).toMatchObject({ assignee: "chat", computer });
        expect(withOwnChanges({ ...opened, assignee: "codex", repoUrl: "a/b" }, opened, onComputer)).toMatchObject({
            assignee: "computer",
            computer,
            repoUrl: "",
        });
    });

    it("keeps a field the person cleared", () => {
        expect(withOwnChanges({ ...opened, title: "Newer" }, opened, { ...opened, model: undefined }).model).toBeUndefined();
    });
});

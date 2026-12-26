import { describe, expect, it } from "vitest";

import { LunoraError } from "lunorash/server";

import { ACCOUNT_CLOSED_CODE } from "../tasks/account";
import { checkedWorkflowTarget, workflowInputs, workflowRefusal } from "./workflow-target";

const PROJECTS: Record<string, { projectType: string; userId: string }> = {
    chat: { projectType: "chat", userId: "user-a" },
    mine: { projectType: "workflow", userId: "user-a" },
    theirs: { projectType: "workflow", userId: "user-b" },
};

const ctx = { db: { projects: { findFirst: async ({ where }: { where: { _id: string } }) => PROJECTS[where._id] ?? null } } };
const plain = { precheck: false, quietWhenEmpty: false, readsMail: false, userId: "user-a" };

describe(checkedWorkflowTarget, () => {
    it("keeps a workflow of the person's own, without empty inputs", async () => {
        await expect(checkedWorkflowTarget(ctx as never, { inputs: { empty: "", topic: "a" }, projectId: "mine" }, plain)).resolves.toStrictEqual({
            inputs: { topic: "a" },
            projectId: "mine",
        });
        await expect(checkedWorkflowTarget(ctx as never, undefined, { ...plain, botId: "bot" })).resolves.toBeUndefined();
    });

    it.each([
        ["another person's workflow", "theirs", {}, "Workflow not found"],
        ["a chat project", "chat", {}, "Workflow not found"],
        ["a missing one", "gone", {}, "Workflow not found"],
        ["a bot's routine", "mine", { botId: "bot" }, "cannot have a bot"],
        ["a routine that checks first", "mine", { precheck: true }, "cannot have a bot"],
        ["a quiet routine", "mine", { quietWhenEmpty: true }, "cannot have a bot"],
        ["a watcher of the person's mail", "mine", { readsMail: true }, "A mail trigger cannot start a workflow"],
    ])("refuses %s", async (_case, projectId, routine, reason) => {
        await expect(checkedWorkflowTarget(ctx as never, { projectId }, { ...plain, ...routine })).rejects.toThrow(reason);
    });
});

it("blames the trigger for a refusal its owner can fix, not for a full queue, a closed account or a fault", () => {
    expect(workflowRefusal(new LunoraError("BAD_REQUEST", "topic: is required"))).toStrictEqual({ isPassing: false, reason: "topic: is required" });
    expect(workflowRefusal(new LunoraError("TOO_MANY_REQUESTS", "Too many"))).toStrictEqual({ isPassing: true, reason: "Too many" });
    expect(workflowRefusal(new LunoraError("FORBIDDEN", "Closed", { data: { code: ACCOUNT_CLOSED_CODE } }))).toStrictEqual({
        isPassing: true,
        reason: "Closed",
    });
    expect(workflowRefusal(new LunoraError("FORBIDDEN", "You left"))).toStrictEqual({ isPassing: false, reason: "You left" });
    expect(workflowRefusal(new Error("socket closed"))).toBeUndefined();
});

describe(workflowInputs, () => {
    it("fills inputs from the delivery's JSON, or its text", () => {
        expect(workflowInputs({ branch: "{{payload.ref}}", fixed: "x" }, '{"ref":"main"}')).toStrictEqual({ branch: "main", fixed: "x" });
        expect(workflowInputs({ all: "Got: {{payload}}" }, "The page changed")).toStrictEqual({ all: "Got: The page changed" });
    });

    it("refuses an input the delivery cannot fill, and does not read the filled text for more placeholders", () => {
        expect(() => workflowInputs({ branch: "{{payload.ref}}" }, "{}")).toThrow('"branch" cannot be filled');
        expect(workflowInputs({ note: "{{payload.text}}" }, '{"text":"{{payload.secret}}","secret":"s"}')).toStrictEqual({ note: "{{payload.secret}}" });
    });
});

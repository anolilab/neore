/** What a failed task round persists for the user to read: our own wording, never raw provider text. */
import { describe, expect, it } from "vitest";

import { AgentRunError, LEFT_ORGANIZATION_MESSAGE } from "../chat/lib/agent-run";
import { USER_FACING_ERRORS } from "../chat/lib/user-facing-error";
import { failureOutcome, TaskRunError, taskErrorMessage } from "./run-error";

describe(taskErrorMessage, () => {
    it("never persists a raw gateway error", () => {
        const raw = new Error("Gateway model proxy failed (502): upstream https://internal.example/v1 said no");

        expect(taskErrorMessage(raw, "gpt-x")).toBe(USER_FACING_ERRORS.unavailable);
    });

    it("blames the user's own endpoint for a custom model", () => {
        expect(taskErrorMessage(new Error("connect ECONNREFUSED 10.0.0.1:443"), "custom:p1/llama")).toBe(USER_FACING_ERRORS.customEndpoint);
    });

    it("keeps the runner's own wording", () => {
        expect(taskErrorMessage(new TaskRunError("The agent finished without producing an answer."), undefined)).toBe(
            "The agent finished without producing an answer.",
        );
    });

    it.each(["account-closed", "local-endpoint", "plan-required"] as const)("keeps the run's own words for a refusal (%s)", (kind) => {
        expect(taskErrorMessage(new AgentRunError(kind, "What would have to change."), "gpt-x")).toBe("What would have to change.");
    });

    it("words a removed custom endpoint itself, not in the run's words", () => {
        expect(taskErrorMessage(new AgentRunError("custom-endpoint", "Endpoint p1 is gone"), "custom:p1/llama")).toBe(USER_FACING_ERRORS.customEndpoint);
    });

    it("tells the owner they left the task's organization", () => {
        expect(taskErrorMessage(new AgentRunError("left-organization", LEFT_ORGANIZATION_MESSAGE), "gpt-x")).toBe(LEFT_ORGANIZATION_MESSAGE);
    });
});

describe(failureOutcome, () => {
    it.each([
        ["left-organization", "permanent"],
        ["plan-required", "user-fixable"],
        ["custom-endpoint", "user-fixable"],
        ["organization-policy", "user-fixable"],
        ["account-closed", undefined],
    ] as const)("counts %s as a trigger does", (kind, outcome) => {
        expect(failureOutcome(new AgentRunError(kind, "x"))).toBe(outcome);
    });

    it("counts no other failure", () => {
        expect(failureOutcome(new TaskRunError("x"))).toBeUndefined();
        expect(failureOutcome(new Error("Gateway timeout"))).toBeUndefined();
    });
});

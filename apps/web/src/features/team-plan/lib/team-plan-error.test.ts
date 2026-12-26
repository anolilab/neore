import { describe, expect, it } from "vitest";

import { isTeamPlanRequired } from "./team-plan-error";

describe("isTeamPlanRequired", () => {
    it.each([
        ["better-auth's shape", { error: { code: "TEAM_PLAN_REQUIRED" } }],
        ["a Lunora error", Object.assign(new Error("English text"), { data: { code: "TEAM_PLAN_REQUIRED", organizationId: "org-1" } })],
        ["a plain code", { code: "TEAM_PLAN_REQUIRED" }],
    ])("sees the refusal in %s", (_name, error) => {
        expect(isTeamPlanRequired(error)).toBe(true);
    });

    it.each([
        [null],
        [undefined],
        ["TEAM_PLAN_REQUIRED"],
        [new Error("TEAM_PLAN_REQUIRED")],
        [{ data: { code: "WOULD_LOCK_OUT" } }],
        [{ error: { code: "FORBIDDEN" } }],
    ])("does not take %s for it", (error) => {
        expect(isTeamPlanRequired(error)).toBe(false);
    });
});

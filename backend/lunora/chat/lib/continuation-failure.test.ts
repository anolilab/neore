/**
 * What a failed approval continuation tells the person and a waiting parent: a reason that will not change is said as it is, so
 * the owner is not told to retry something that fails the same way every time.
 */
import { describe, expect, it } from "vitest";

import { AgentRunError, continuationFailureMessage } from "./agent-run";
import { ORGANIZATION_MODEL_POLICY_MESSAGE, OrganizationModelPolicyError } from "./policy-space";

describe("continuationFailureMessage", () => {
    it.each(["account-closed", "left-organization", "local-endpoint", "plan-required", "skill"] as const)(
        "says why a run was refused (%s), not to retry",
        (kind) => {
            expect(continuationFailureMessage(new AgentRunError(kind, "What would have to change."))).toBe("What would have to change.");
        },
    );

    it("tells a person whose organization's policy could not be read so, whichever way the error reached it", () => {
        expect(continuationFailureMessage(new OrganizationModelPolicyError())).toBe(ORGANIZATION_MODEL_POLICY_MESSAGE);
        expect(continuationFailureMessage(new AgentRunError("organization-policy", "Your organization allows only its listed models."))).toBe(
            "Your organization allows only its listed models.",
        );
    });

    it("says a request that is no longer pending is gone", () => {
        expect(continuationFailureMessage(new AgentRunError("stale-approval", "anything"))).toBe("This tool request is no longer pending.");
    });

    it("asks for a retry after any other failure, without its details", () => {
        expect(continuationFailureMessage(new Error("gateway timed out"))).toBe("An error occurred while continuing the response. Please try again.");
        expect(continuationFailureMessage(new AgentRunError("custom-endpoint", "Endpoint p1 is gone"))).toBe(
            "An error occurred while continuing the response. Please try again.",
        );
    });
});

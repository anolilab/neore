import { describe, expect, it, vi } from "vitest";

import { ErrorUtilities, GatewayDeadlineError, NetworkError, PromptTooLongError, TimeoutError, ValidationError } from ".";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted); a descriptor carries its English source.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            const text = String.raw({ raw: strings }, ...values);

            return { id: text, message: text };
        },
        plural: () => "",
    };
});

describe("ErrorUtilities.getUserMessage", () => {
    it("gives any other timeout the generic wording", () => {
        expect(ErrorUtilities.getUserMessage(new TimeoutError(30_000))).toBe("The request timed out. Please try again.");
    });

    it("tells a chat gateway deadline to check the conversation, not that the connection failed", () => {
        const message = ErrorUtilities.getUserMessage(new GatewayDeadlineError(30_000));

        expect(message).toContain("may still complete");
        expect(message).not.toContain("Connection error");
    });

    it("keeps the connection wording for a plain network error", () => {
        expect(ErrorUtilities.getUserMessage(new NetworkError("offline"))).toContain("Connection error");
    });
});

describe("ErrorUtilities.getUserMessage of a prompt that is too long", () => {
    it.each([
        ["prompt", "The prompt is too long. Please keep it under 10,000 characters."],
        ["system", "The system prompt is too long. Please keep it under 10,000 characters."],
        ["previous", "The previous prompt is too long. Please keep it under 10,000 characters."],
    ] as const)("words the %s from its subject and limit, not from the English message", (subject, expected) => {
        expect(ErrorUtilities.getUserMessage(new PromptTooLongError(subject, 10_000))).toBe(expected);
    });

    it("leaves another validation error as it is", () => {
        expect(ErrorUtilities.getUserMessage(new ValidationError("Name is required"))).toBe("Name is required");
    });
});

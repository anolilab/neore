/** The streaming run reads its body only for a signed-in caller, caps it, and refuses a body that is not the documented shape. */
import { describe, expect, it, vi } from "vitest";

import { MAX_LENGTH } from "../lib/validators";
import streamWorkflowHttpAction from "./http";

const signedIn = vi.hoisted(() => {
    return { value: true };
});

vi.mock("../auth/lib/helper", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/helper")>()),
        getCurrentUserInternal: async () => (signedIn.value ? { _id: "user-1" } : undefined),
    };
});

const post = async (body: string) => {
    const runMutation = vi.fn();
    const runQuery = vi.fn(async () => undefined);
    const response = await streamWorkflowHttpAction({ runMutation, runQuery } as never, new Request("https://x/workflow/stream", { body, method: "POST" }));

    return { response, runMutation, runQuery };
};

describe("/workflow/stream body", () => {
    it.each([
        ["malformed JSON", "{"],
        ["null", "null"],
        ["an array", "[]"],
        ["a missing projectId", "{}"],
        ["a non-string projectId", JSON.stringify({ projectId: 7 })],
        ["variables that are an array", JSON.stringify({ projectId: "p1", variables: [] })],
        ["a non-string variable", JSON.stringify({ projectId: "p1", variables: { a: 1 } })],
        ["a variable value over the limit", JSON.stringify({ projectId: "p1", variables: { a: "x".repeat(MAX_LENGTH.document + 1) } })],
    ])("answers 400 for %s", async (_name, body) => {
        const { response, runMutation } = await post(body);

        expect(response.status).toBe(400);
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("answers 413 for a body past the cap", async () => {
        const { response } = await post(JSON.stringify({ projectId: "p1", variables: { a: "x".repeat(MAX_LENGTH.document * 5) } }));

        expect(response.status).toBe(413);
    });

    it("answers 401 before it reads the body", async () => {
        signedIn.value = false;

        try {
            const { response } = await post("null");

            expect(response.status).toBe(401);
        } finally {
            signedIn.value = true;
        }
    });
});

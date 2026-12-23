/** The streaming run the web editor uses starts nothing while the person has paused everything. */
import { describe, expect, it, vi } from "vitest";

import streamWorkflowHttpAction from "./http";

vi.mock("../auth/lib/helper", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/helper")>()),
        getCurrentUserInternal: async () => {
            return { _id: "user-1" };
        },
    };
});

describe("/workflow/stream while paused", () => {
    it("answers 409 PAUSED and reads nothing else", async () => {
        const runQuery = vi.fn(async () => {
            return { ownThread: true, scope: "all" };
        });
        const runMutation = vi.fn();

        const response = await streamWorkflowHttpAction(
            { runMutation, runQuery } as never,
            new Request("https://x/workflow/stream", { body: JSON.stringify({ projectId: "p1" }), method: "POST" }),
        );

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toMatchObject({ code: "PAUSED" });
        expect(runMutation).not.toHaveBeenCalled();
    });
});

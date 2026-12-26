/** The workflow engine's "instance exists" answers a start whose stable id was already taken. */
import { describe, expect, it } from "vitest";

import { INSTANCE_EXISTS, startDeletionWorkflow } from "./workflow-actions";

describe("INSTANCE_EXISTS", () => {
    it.each(["instance.already_exists", "Error: AlreadyExists", "workflow instance already exists", "ALREADY_EXISTS", "already-exist"])(
        "matches %s",
        (text) => {
            expect(INSTANCE_EXISTS.test(text)).toBe(true);
        },
    );

    it("does not match another failure", () => {
        expect(INSTANCE_EXISTS.test("instance.not_found")).toBe(false);
        expect(INSTANCE_EXISTS.test("workflow engine unavailable")).toBe(false);
    });
});

describe("startDeletionWorkflow", () => {
    it("fails the request when the workflow cannot be started, so the person can sign in and ask again", async () => {
        const writes: unknown[] = [];
        const context = {
            runMutation: async (_reference: unknown, args: unknown) => {
                writes.push(args);
            },
            workflows: {
                get: () => {
                    return {
                        create: async () => {
                            throw new Error("workflow engine unavailable");
                        },
                    };
                },
            },
        };
        const start = async (args: object) =>
            await (startDeletionWorkflow as unknown as { handler: (ctx: unknown, args: object) => Promise<null> }).handler(context, {
                requestId: "request-1",
                userEmail: "user@example.com",
                userId: "user-1",
                ...args,
            });

        await expect(start({})).rejects.toThrow("workflow engine failed");
        expect(writes).toStrictEqual([
            { errorMessage: "The deletion stopped before it was complete", fromStatus: ["pending"], requestId: "request-1", status: "failed" },
        ]);

        // A successor's start is retried by the run that makes it: the request is still being worked on.
        await expect(start({ instanceId: "deletion-request-1-abc" })).rejects.toThrow("workflow engine failed");
        expect(writes).toHaveLength(1);
    });
});

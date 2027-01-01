/**
 * A run that pauses on an approval or a question ends its stream `done`, so a reader that asks
 * (`withPendingRequest`) is told the reply is not finished: a person has to answer first.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { measureDb } from "../../../../test/db-cost";
import schema from "../../../schema";
import { addChunk, createStream, getChunksAfter } from "./library";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
let streamId: string;

const config = {
    autoMediaEnrichment: false,
    mcpServerNames: [],
    model: "m",
    researchDepth: "balanced" as const,
    searchMode: "chat",
    shouldAutoContinue: false,
    toolNames: [],
};

const message = async (order: number, content: Record<string, unknown>) =>
    await harness.run(
        async (context: any) =>
            await context.db.insert("messages", { message: content, order, status: "success", stepOrder: 0, text: "", threadId, tool: false, userId: "u1" }),
    );

const pauseOn = async (toolName: string, input: Record<string, unknown>) => {
    await message(0, { content: "hi", role: "user" });
    await message(1, {
        content: [
            { input, toolCallId: "call1", toolName, type: "tool-call" },
            { approvalId: "ap1", toolCallId: "call1", type: "tool-approval-request" },
        ],
        role: "assistant",
    });
};

const record = async (createdAt: number, status: "approved" | "pending" = "pending") =>
    await harness.run(
        async (context: any) => await context.db.insert("toolApprovalRuns", { approvalId: "ap1", config, createdAt, status, threadId, userId: "u1" }),
    );

const finish = async () => await harness.run(async (context: any) => await context.runMutation(addChunk, { final: true, streamId, text: "Checking." }));

const read = async (withPendingRequest?: boolean) =>
    (await harness.run(
        async (context: any) =>
            await context.runQuery(getChunksAfter, { afterIndex: 0, streamId, ...(withPendingRequest !== undefined && { withPendingRequest }) }),
    )) as { pendingRequest?: unknown; status: string };

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    await harness.run(async (context: any) => {
        threadId = await context.db.insert("threads", { model: "m", status: "running", title: "t", userId: "u1" });
        streamId = await context.runMutation(createStream, { messageId: "m1", streamingConfig: { contentType: "text", model: "m" }, threadId, userId: "u1" });
    });
});

afterEach(() => {
    harness.close();
});

describe("getChunksAfter pendingRequest", () => {
    it("reports an askUser question the run paused on, with its text", async () => {
        await pauseOn("askUser", { question: "Which environment?" });
        await record(Date.now() + 1);
        await finish();

        expect(await read(true)).toMatchObject({
            pendingRequest: { question: "Which environment?", toolCallId: "call1", toolName: "askUser" },
            status: "done",
        });
    });

    it("reports a tool approval by tool name, with no question", async () => {
        await pauseOn("webSearch", { query: "x" });
        await record(Date.now() + 1);
        await finish();

        const { pendingRequest } = await read(true);

        expect(pendingRequest).toStrictEqual({ toolCallId: "call1", toolName: "webSearch" });
    });

    it("says nothing unless asked, and nothing before the stream is done", async () => {
        await pauseOn("askUser", { question: "Which?" });
        await record(Date.now() + 1);

        expect(await read(true)).not.toHaveProperty("pendingRequest");
        await finish();
        expect(await read()).not.toHaveProperty("pendingRequest");
        expect(await read(false)).not.toHaveProperty("pendingRequest");
    });

    it("ignores a request from an earlier turn and one already answered", async () => {
        await pauseOn("askUser", { question: "Which?" });
        await record(1);
        await finish();

        expect(await read(true)).not.toHaveProperty("pendingRequest");

        await harness.run(async (context: any) => {
            const row = await context.db.toolApprovalRuns.findFirst({ where: { approvalId: "ap1" } });

            await context.db.patch("toolApprovalRuns", row._id, { createdAt: Date.now() + 1, status: "approved" });
        });

        expect(await read(true)).not.toHaveProperty("pendingRequest");
    });

    describe("with several pending rows on the thread", () => {
        const seedPause = async () => {
            await message(0, { content: "hi", role: "user" });
            await message(1, {
                content: ["ap2", "ap4", "ap5"].flatMap((approvalId) => [
                    {
                        input: approvalId === "ap2" ? { question: "Which?" } : {},
                        toolCallId: `call-${approvalId}`,
                        toolName: approvalId === "ap2" ? "askUser" : "webSearch",
                        type: "tool-call",
                    },
                    { approvalId, toolCallId: `call-${approvalId}`, type: "tool-approval-request" },
                ]),
                role: "assistant",
            });
            await message(2, { content: [{ approvalId: "ap2", approved: true, type: "tool-approval-response" }], role: "tool" });

            // `ap1` and `ap3` name no request of the latest turn, `ap2` is answered there: the first live one is `ap4`.
            const now = Date.now();

            await harness.run(async (context: any) => {
                for (const [index, approvalId] of ["ap1", "ap2", "ap3", "ap4", "ap5"].entries()) {
                    await context.db.insert("toolApprovalRuns", { approvalId, config, createdAt: now + index + 1, status: "pending", threadId, userId: "u1" });
                }
            });
        };

        it("reports the first request the latest turn still holds, behind rows it has answered or never held", async () => {
            await seedPause();
            await finish();

            expect(await read(true)).toMatchObject({ pendingRequest: { toolCallId: "call-ap4", toolName: "webSearch" } });
        });

        it("reads the thread and the latest turn once however many rows it looks through", async () => {
            await seedPause();
            await finish();

            const { cost, result } = await measureDb(async () => await read(true));

            expect(result).toMatchObject({ pendingRequest: { toolCallId: "call-ap4" } });
            // `db.get("threads", …)` is a "get probe"; nothing else on this path reads by id.
            expect({ messages: cost.byTable.messages, threads: cost.byTable["(get probe)"] }).toStrictEqual({ messages: 1, threads: 1 });
        });
    });
});

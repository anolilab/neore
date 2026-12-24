/**
 * The note on a reply about a connector to sign in to again is written by the run's own end-of-run job and nobody else: the
 * mutation is internal, and it leaves another person's row, a row that is not a reply, and a note already there alone.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ConnectorStatePart } from "../agent/connector-state-shape";
import { readConnectorStates } from "../agent/connector-state-shape";
import schema from "../schema";
import { recordConnectorState } from "./connector-state";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const notion = { kind: "signed_out" as const, name: "Notion", slug: "notion" };
const linear = { kind: "error" as const, name: "Linear", slug: "linear" };

const seed = async (row: { providerMetadata?: unknown; role: "assistant" | "user"; userId: string }): Promise<string> =>
    await harness.run(async (context: any) => {
        const threadId = await context.db.insert("threads", { createdAt: 1, status: "active", title: "t", userId: "alice" });

        return await context.db.insert("messages", {
            message: { content: [{ text: "hi", type: "text" }], role: row.role },
            order: 1,
            ...(row.providerMetadata !== undefined && { providerMetadata: row.providerMetadata }),
            status: "success",
            stepOrder: 1,
            threadId,
            tool: false,
            userId: row.userId,
        });
    });

const record = async (messageId: string, userId: string, connectors: ConnectorStatePart[] = [notion]): Promise<void> => {
    await harness.run(async (context: any) => {
        await context.runMutation(recordConnectorState, { connectors, messageId, userId });
    });
};

const noteOf = async (messageId: string): Promise<unknown> =>
    await harness.run(async (context: any) => {
        const row = await context.db.get("messages", messageId);

        return readConnectorStates(row.providerMetadata);
    });

describe("recordConnectorState", () => {
    it("leaves the note on the reply the run wrote, beside what the row already held", async () => {
        const messageId = await seed({ providerMetadata: { neore: { billed: true } }, role: "assistant", userId: "alice" });

        await record(messageId, "alice", [notion, linear]);

        await expect(noteOf(messageId)).resolves.toStrictEqual([notion, linear]);
        const kept = await harness.run(async (context: any) => {
            const row = await context.db.get("messages", messageId);

            return row.providerMetadata.neore.billed;
        });

        expect(kept).toBe(true);
    });

    it("leaves another person's row alone", async () => {
        const messageId = await seed({ role: "assistant", userId: "alice" });

        await record(messageId, "mallory");

        await expect(noteOf(messageId)).resolves.toStrictEqual([]);
    });

    it("leaves a row that is not a reply alone", async () => {
        const messageId = await seed({ role: "user", userId: "alice" });

        await record(messageId, "alice");

        await expect(noteOf(messageId)).resolves.toStrictEqual([]);
    });

    it("keeps the first note when the job runs again", async () => {
        const messageId = await seed({ role: "assistant", userId: "alice" });

        await record(messageId, "alice", [notion]);
        await record(messageId, "alice", [linear]);

        await expect(noteOf(messageId)).resolves.toStrictEqual([notion]);
    });
});

/**
 * A sub-agent's result is posted into the owner's thread as the agent's report, which can quote what it read in the owner's material.
 * In a thread others can read it is stored masked with the owner's terms, naming them; a private thread keeps it as it is.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const { default: schema } = await import("../schema");
const { encryptKey } = await import("../lib/encryption");
const { admitSubAgentRun, finishRun } = await import("./functions");

const COLLABORATOR = "collaborator";

let harness: ReturnType<typeof lunoraTest>;
let owner: string;
let threadId: string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    owner = (await harness.run(
        (async (ctx: any) =>
            await ctx.db.insert("user", {
                createdAt: 0,
                email: "owner@example.com",
                emailVerified: true,
                name: "O",
                updatedAt: 0,
            })) as never,
    )) as string;
    threadId = (await harness.run((async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: owner })) as never)) as string;
});

afterEach(() => {
    harness.close();
});

const setup = async ({ shared }: { shared: boolean }) => {
    await harness.run((async (ctx: any) => {
        if (shared) {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: owner, ownerId: owner, permission: "write", threadId, userId: COLLABORATOR });
        }

        await ctx.db.insert("aiUserPreferences", {
            sensitiveTermsEncrypted: await encryptKey(JSON.stringify([{ id: "0a1b2c3d", term: "Anna Müller" }]), "sensitive-terms"),
            userId: owner,
        });
    }) as never);
};

const postResult = async () => {
    const runId = (await harness.run((async (ctx: any) => {
        const admitted = await admitSubAgentRun(ctx, { parentThreadId: threadId, task: "Research", toolCallId: "call-0", userId: owner } as never);

        if ("error" in admitted) {
            throw new Error(String(admitted.error));
        }

        return await ctx.db.insert("subAgentRuns", admitted.row);
    }) as never)) as string;

    await harness.run((async (ctx: any) => await finishRun(ctx, runId as never, { kind: "succeeded", result: "The file is Anna Müller's." })) as never);

    const rows = (await harness.run(
        (async (ctx: any) =>
            await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", threadId))
                .collect()) as never,
    )) as Record<string, any>[];

    return rows;
};

describe("a sub-agent's result posted into the parent thread", () => {
    it("is stored masked with the owner's terms in a shared thread, naming them", async () => {
        await setup({ shared: true });
        const [row] = await postResult();

        expect(JSON.stringify(row!.message)).not.toContain("Anna");
        expect(JSON.stringify(row!.message)).toContain("0a1b2c3d");
        expect(row!.maskOwner).toBe(owner);
    });

    it("is kept as it is in a private thread", async () => {
        await setup({ shared: false });
        const [row] = await postResult();

        expect(JSON.stringify(row!.message)).toContain("Anna Müller");
        expect(row!.maskOwner).toBeUndefined();
    });
});

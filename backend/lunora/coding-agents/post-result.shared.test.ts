/**
 * A coding agent's report is posted into the owner's thread as an assistant message, and can quote what the agent read in the owner's
 * files. In a thread others can read it is stored masked with the owner's terms, naming them; a private thread keeps it as it is.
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
const { postRunResult } = await import("./functions");

const OWNER = "owner";
const COLLABORATOR = "collaborator";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const post = async ({ shared }: { shared: boolean }) => {
    await harness.run((async (ctx: any) => {
        threadId = await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER });

        if (shared) {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: COLLABORATOR });
        }

        await ctx.db.insert("aiUserPreferences", {
            sensitiveTermsEncrypted: await encryptKey(JSON.stringify([{ id: "0a1b2c3d", term: "Anna Müller" }]), "sensitive-terms"),
            userId: OWNER,
        });
    }) as never);
    await harness.run((async (ctx: any) => {
        const runId = await ctx.db.insert("codingAgentRuns", {
            agent: "claude_code",
            createdAt: 1,
            log: "",
            openPr: false,
            prompt: "Fix it",
            repoUrl: "https://github.com/a/b.git",
            status: "succeeded",
            updatedAt: 1,
            userId: OWNER,
        });

        await ctx.runMutation(postRunResult, { agentName: "claude-code", runId, text: "The file is Anna Müller's.", threadId, userId: OWNER });
    }) as never);

    return (await harness.run(
        (async (ctx: any) =>
            await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", threadId))
                .collect()) as never,
    )) as Record<string, any>[];
};

describe("a coding agent's report posted into the owner's thread", () => {
    it("is stored masked with the owner's terms in a shared thread, naming them", async () => {
        const [row] = await post({ shared: true });

        expect(JSON.stringify(row!.message)).not.toContain("Anna");
        expect(JSON.stringify(row!.message)).toContain("0a1b2c3d");
        expect(row!.maskOwner).toBe(OWNER);
    });

    it("is kept as it is in a private thread", async () => {
        const [row] = await post({ shared: false });

        expect(JSON.stringify(row!.message)).toContain("Anna Müller");
        expect(row!.maskOwner).toBeUndefined();
    });
});

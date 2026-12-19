/**
 * A goal's continuation prompt quotes the goal, which holds its owner's words. In a thread others can read it is stored masked with the
 * owner's terms, naming them; when their terms are on another shard the goal ends before the round is paid, rather than store the text
 * unmasked.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

vi.mock("../../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

vi.mock("../../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});

const shard = vi.hoisted(() => {
    return { current: undefined as string | undefined };
});

vi.mock("../../lib/shard-context", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/shard-context")>()),
        servesUser: (userId: string) => shard.current === undefined || shard.current === userId,
    };
});

const { default: schema } = await import("../../schema");
const { encryptKey } = await import("../../lib/encryption");
const { claimGoalRound, recordGoalVerdict, startGoal } = await import("./internal");

const OWNER = "owner";
const COLLABORATOR = "collaborator";
const GOAL = "Ship the report for Anna Müller";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
let promptId: string;

beforeEach(() => {
    harness = lunoraTest(schema as never);
    shard.current = undefined;
});

afterEach(() => {
    harness.close();
});

const run = async (reference: unknown, args: Record<string, unknown>): Promise<any> =>
    await harness.run((async (ctx: any) => await ctx.runMutation(reference, args)) as never);

const setup = async ({ shared = true, withTerms = true }: { shared?: boolean; withTerms?: boolean } = {}) => {
    await harness.run((async (ctx: any) => {
        threadId = await ctx.db.insert("threads", { status: "running", title: "Chat", userId: OWNER });

        if (shared) {
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: COLLABORATOR });
        }

        if (withTerms) {
            await ctx.db.insert("aiUserPreferences", {
                sensitiveTermsEncrypted: await encryptKey(JSON.stringify([{ id: "0a1b2c3d", term: "Anna Müller" }]), "sensitive-terms"),
                userId: OWNER,
            });
        }

        promptId = await ctx.db.insert("messages", {
            message: { content: "Make the report", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            text: "Make the report",
            threadId,
            tool: false,
            userId: OWNER,
        });
    }) as never);
};

/** Starts a goal and records an unmet round, the way the review job does. */
const nextRound = async () => {
    const started = await run(startGoal, { config: { model: "m", searchMode: "chat" }, promptMessageId: promptId, text: GOAL, threadId, userId: OWNER });

    expect(started.ok).toBe(true);
    expect(await run(claimGoalRound, { goalId: started.goalId, round: 1 })).not.toBeNull();

    const outcome = await run(recordGoalVerdict, { costMicrodollars: 0, goalId: started.goalId, met: false, reason: "Not yet.", round: 1 });

    return { goalId: started.goalId as string, outcome };
};

const row = async (id: string) => (await harness.run((async (ctx: any) => await ctx.db.get("messages", id)) as never)) as Record<string, any>;
const goalRow = async (id: string) => (await harness.run((async (ctx: any) => await ctx.db.get("threadGoals", id)) as never)) as Record<string, any>;

describe("a goal's continuation prompt in a shared thread", () => {
    it("is stored masked with the owner's terms, naming them", async () => {
        await setup();
        const { outcome } = await nextRound();

        expect(outcome.outcome).toBe("continue");

        const stored = await row(outcome.next.messageId);

        expect(JSON.stringify(stored.message)).not.toContain("Anna");
        expect(JSON.stringify(stored.message)).toContain("0a1b2c3d");
        expect(stored.maskOwner).toBe(OWNER);
    });

    it("is kept as it is in a private thread", async () => {
        await setup({ shared: false });
        const { outcome } = await nextRound();
        const stored = await row(outcome.next.messageId);

        expect(JSON.stringify(stored.message)).toContain("Anna Müller");
        expect(stored.maskOwner).toBeUndefined();
    });

    it("ends the goal, with no round paid, when the owner's terms are on another shard", async () => {
        shard.current = COLLABORATOR;
        await setup({ withTerms: false });
        const { goalId, outcome } = await nextRound();

        expect(outcome).toEqual({ outcome: "ended" });
        expect(await goalRow(goalId)).toMatchObject({ status: "stopped", stopReason: "error" });
        const streams = (await harness.run((async (ctx: any) => await ctx.db.query("persistentStreams").collect()) as never)) as unknown[];

        expect(streams).toHaveLength(0);
    });
});

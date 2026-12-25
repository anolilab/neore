/**
 * What `checkLimits` says is left is what a charge would find: every case charges through the real admission or limiter first and
 * reads through the tool itself, on the real schema.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../../test/registered-api";
import { type ToolCtx, wrapTools } from "../../agent/client/create-tool";
import { applyLimit } from "../../lib/rate-limiter-mutations";
import schema from "../../schema";
import { admitSubAgentRun } from "../../sub-agents/functions";
import { chargeDailyUnit } from "../daily-charge";
import type { LimitsOutput } from "../lib/limits-output";
import checkLimitsTool from "./check-limits";
import { takeImageQuota } from "./image-quota";

const registry = vi.hoisted(() => new Map<string, unknown>());
const failing = vi.hoisted(() => {
    return { credits: false };
});

vi.mock("../../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../../auth/lib/settings-resolver", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../auth/lib/settings-resolver")>();

    return {
        ...original,
        getUserEffectiveSettings: async (...args: Parameters<typeof original.getUserEffectiveSettings>) => {
            if (failing.credits) {
                throw new Error("D1 is down");
            }

            return await original.getUserEffectiveSettings(...args);
        },
    };
});

beforeAll(async () => {
    registerModule(registry, "auth_billing", await import("../../auth/billing"));
    registerModule(registry, "auth_functions", await import("../../auth/functions"));
    registerModule(registry, "chat_daily_charge", await import("../daily-charge"));
    registerModule(registry, "lib_rate_limiter_mutations", await import("../../lib/rate-limiter-mutations"));
    registerModule(registry, "usage_run_limits", await import("../../usage/run-limits"));
}, 30_000);

const DIGIT = /\d/u;

let harness: ReturnType<typeof lunoraTest>;
let owner: string;
let threadId: string;

const insertUser = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("user", {
                createdAt: 0,
                email: `u${String(Math.random())}@example.com`,
                emailVerified: true,
                name: "U",
                updatedAt: 0,
                ...fields,
            }),
    );

const insertThread = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: owner, ...fields }));

const share = async (userId: string): Promise<void> => {
    await harness.run(
        async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: owner, ownerId: owner, permission: "write", threadId, userId }),
    );
};

/** A paid organization with `members`, each with a balance of 500 credits of which 200 are used. */
const insertOrganization = async (members: ReadonlyArray<string>): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const organizationId = await ctx.db.insert("organization", { baseTier: "pro", createdAt: 0, creditsPerUser: 500, name: "Acme", slug: "acme" });

        for (const [index, userId] of members.entries()) {
            const memberId = await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId });

            await ctx.db.insert("memberCredits", { memberId, organizationId, usedCredits: 200 + index, userId });
        }

        return organizationId;
    });

const check = async (context: Record<string, unknown> = {}): Promise<LimitsOutput> =>
    await harness.run(async (ctx: any) => {
        const run = { dispatchOrigin: "lead", runQuery: ctx.runQuery, startedBy: owner, threadId, userId: owner, ...context } as unknown as ToolCtx;
        const tool = wrapTools(run, { checkLimits: checkLimitsTool })["checkLimits"]!;

        return (await (tool.execute as any).call(tool, {}, { messages: [], toolCallId: "call-1" })) as LimitsOutput;
    });

const subAgentsNow = async (): Promise<LimitsOutput["subAgents"]> => {
    const { subAgents } = await check();

    return subAgents;
};

const row = (output: LimitsOutput, name: string) => output.limits.find(({ limit }) => limit === name);

const delegate = async (toolCallId: string) =>
    await harness.run(async (ctx: any) => {
        const admitted = await admitSubAgentRun(ctx, { parentThreadId: threadId, task: "Look it up", toolCallId, userId: owner });

        if ("row" in admitted) {
            await ctx.db.insert("subAgentRuns", admitted.row);
        }

        return admitted;
    });

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    failing.credits = false;
    owner = await insertUser();
    threadId = await insertThread();
});

afterEach(() => {
    harness.close();
});

describe("checkLimits", () => {
    it("counts what the charges took, and takes nothing itself", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.runMutation(chargeDailyUnit, { count: 3, kind: "Text", userId: owner });
            await takeImageQuota({ runMutation: ctx.runMutation, runQuery: ctx.runQuery } as never, owner, 2);
            await applyLimit(ctx, { identifier: owner, key: "chat/dailyVideo:free" });
        });
        await check();

        const output = await check();

        expect(row(output, "messages")).toMatchObject({ cap: 20, left: 17, state: "available", used: 3 });
        expect(row(output, "messages")?.resetsAt).toBeGreaterThan(Date.now());
        expect(row(output, "images")).toMatchObject({ left: 3, used: 2 });
        expect(row(output, "videos")).toMatchObject({ left: 4, used: 1 });
        expect(row(output, "taskRuns")).toStrictEqual({ cap: 10, left: 10, limit: "taskRuns", state: "available", used: 0 });
        expect(row(output, "deepResearch")).toStrictEqual({ limit: "deepResearch", state: "unlimited" });
        expect(output).toMatchObject({ credits: { state: "not_charged" }, space: "personal" });
    });

    it("says how many sub-agents the admission still lets start, and why none may", async () => {
        expect(await subAgentsNow()).toMatchObject({ canStartNow: 3, maxAtOnce: 3, running: 0, state: "available" });

        await delegate("a");
        await delegate("b");
        expect(await subAgentsNow()).toMatchObject({ canStartNow: 1, running: 2 });

        await delegate("c");

        const refused = await delegate("d");

        expect(await subAgentsNow()).toMatchObject({ canStartNow: 0, reason: (refused as { error: string }).error, state: "refused" });
    });

    it("is bound by the daily rounds, not only by how many run at once", async () => {
        await harness.run(async (ctx: any) => await applyLimit(ctx, { count: 9, identifier: owner, key: "tasks/dailyRuns:free" }));
        expect(await subAgentsNow()).toMatchObject({ canStartNow: 1, state: "available" });

        await delegate("a");

        const refused = await delegate("b");

        expect(await subAgentsNow()).toMatchObject({ canStartNow: 0, reason: (refused as { error: string }).error, state: "refused" });
    });

    it("judges by the chat's organization, and tells the member their own credits alone", async () => {
        const organizationId = await insertOrganization([await insertUser(), owner]);

        threadId = await insertThread({ organizationId });

        const output = await check({ organizationId });

        expect(row(output, "messages")).toMatchObject({ cap: 1000 });
        expect(output).toMatchObject({ credits: { cap: 500, left: 299, state: "available", used: 201 }, space: "organization" });
        // Same count as the chat's messages, so background work is not listed twice.
        expect(row(output, "backgroundMessages")).toBeUndefined();
        // A personal chat of the same person draws on their own plan, while their background work draws on the organization's.
        threadId = await insertThread();
        expect(row(await check(), "messages")).toMatchObject({ cap: 20 });
        expect(row(await check(), "backgroundMessages")).toMatchObject({ cap: 1000 });
    });

    it("tells no number in a chat other people can read, a sub-agent's under it included, and still says what is used up", async () => {
        await share(await insertUser());
        await harness.run(async (ctx: any) => await applyLimit(ctx, { count: 5, identifier: owner, key: "chat/dailyImage:free" }));

        const output = await check();

        expect(output.numbersWithheld).toBe(true);
        expect(row(output, "images")).toStrictEqual({ limit: "images", state: "used_up" });
        expect(output.subAgents).toStrictEqual({ state: "available" });
        expect(JSON.stringify(output)).not.toMatch(DIGIT);

        await delegate("a");

        const child = await insertThread({ tags: ["sub-agent"] });

        await harness.run(async (ctx: any) => {
            const run = await ctx.db.query("subAgentRuns").first();

            await ctx.db.patch("subAgentRuns", run._id, { childThreadId: child });
        });
        threadId = child;
        expect(await check()).toHaveProperty("numbersWithheld", true);
    });

    it("reads the collaborator's own limits in their turn, never the owner's", async () => {
        const collaborator = await insertUser();

        await share(collaborator);
        await harness.run(async (ctx: any) => await applyLimit(ctx, { count: 20, identifier: owner, key: "chat/dailyText:free" }));

        const output = await check({ startedBy: collaborator, userId: collaborator });

        expect(row(output, "messages")).toStrictEqual({ limit: "messages", state: "available" });
        expect(output.subAgents).toStrictEqual({ reason: "Only the owner of this conversation can delegate to sub-agents.", state: "refused" });
    });

    it("keeps the owner's numbers from the person whose turn continues as the owner", async () => {
        expect(await check({ startedBy: await insertUser() })).toHaveProperty("numbersWithheld", true);
    });

    it("says unknown for a source that cannot be read, and still answers the rest", async () => {
        const organizationId = await insertOrganization([owner]);

        threadId = await insertThread({ organizationId });
        failing.credits = true;

        const output = await check({ organizationId });

        expect(output.credits).toStrictEqual({ state: "unknown" });
        expect(row(output, "messages")).toMatchObject({ state: "available" });

        const unread = await check({
            runQuery: async () => {
                throw new Error("no shard");
            },
        });

        expect(new Set(unread.limits.filter(({ limit }) => limit !== "deepResearch").map(({ state }) => state))).toStrictEqual(new Set(["unknown"]));
        expect(unread).toMatchObject({ codingAgents: { state: "unknown" }, credits: { state: "unknown" }, subAgents: { state: "unknown" } });
    });

    it("has no daily limit for a platform admin, and refuses background work to a guest", async () => {
        owner = await insertUser({ role: "admin" });
        threadId = await insertThread();

        const admin = await check();

        expect(["messages", "images", "taskRuns"].map((name) => row(admin, name)?.state)).toStrictEqual(["unlimited", "unlimited", "unlimited"]);

        owner = await insertUser({ isAnonymous: true });
        threadId = await insertThread();

        const guest = await check();

        expect(row(guest, "taskRuns")).toStrictEqual({ limit: "taskRuns", state: "not_allowed" });
        expect(guest.codingAgents).toMatchObject({ canStartNow: 0, state: "refused" });
    });

    it("says a run without the delegate tool starts none", async () => {
        const output = await check({ agent: { options: { tools: { checkLimits: {} } } } });

        expect(output.subAgents).toMatchObject({ canStartNow: 0, reason: "This run does not have delegateToSubAgent." });
    });
});

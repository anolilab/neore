/**
 * Compression after extraction is its own scheduled job: the extraction action
 * does not start it as a call it never waits for, and a failure to schedule it
 * never fails the extraction.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { extractMemories } from "./extract";

const { embedMany, generateText, registry } = vi.hoisted(() => {
    return { embedMany: vi.fn(), generateText: vi.fn(), registry: new Map<string, unknown>() };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
// The user's model filters are not what this suite drives: none are set.
// The thread's space is not what these tests are about: a personal one, so no organization's model list is read.
vi.mock("../chat/lib/policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        // A chat that is not on this shard: the space the run resolved and handed over is the job's.
        jobPolicySpace: async (_ctx: unknown, _threadId: string, given: { organizationId?: string | null; policyUserId?: string }) => {
            return { organizationId: given.organizationId ?? null, ...(given.organizationId && given.policyUserId && { policyUserId: given.policyUserId }) };
        },
        threadPolicySpace: async () => {
            return { organizationId: null };
        },
    };
});
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
    };
});

vi.mock("../lib/utility-model", () => {
    return {
        getUtilityModel: async () => {
            return {};
        },
        NoAllowedUtilityModelError: class extends Error {},
    };
});
// The harness action ctx has no `services`; no embedding is wanted here either.
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});
vi.mock("../agent/client/search", () => {
    return { embedMany };
});

const USER = "user-a";
const MESSAGE = "My name is Dana and I work as a nurse in Hamburg, please remember that";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const extract = async (space: { organizationId?: string; policyUserId?: string } = {}) =>
    await harness.action(
        async (ctx: any) =>
            await ctx.runAction(extractMemories, {
                assistantResponse: "Nice to meet you, Dana.",
                quotablePrompt: MESSAGE,
                ...space,
                threadId,
                userId: USER,
                userMessage: MESSAGE,
            }),
    );

beforeAll(async () => {
    registerModule(registry, "chat_sensitive_terms_store", await import("../chat/sensitive-terms-store"));
    registerModule(registry, "memory_functions", await import("./functions"));
    registerModule(registry, "lib_action_cache", await import("../lib/action-cache"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    embedMany.mockRejectedValue(new Error("no embeddings in this test"));
    generateText.mockResolvedValue({
        output: {
            facts: [{ confidence: 90, importance: 80, memory: "The user is a nurse in Hamburg", quote: "work as a nurse in Hamburg", type: "identity" }],
        },
    });

    threadId = await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: USER });
        // A fact is filed only under an organization the person belongs to.
        await ctx.db.insert("member", { createdAt: 0, organizationId: "org-1", role: "member", userId: USER });

        return await ctx.db.insert("threads", { status: "regular", title: "Intro", updatedAt: Date.now(), userId: USER });
    });
});

afterEach(() => {
    harness.close();
    embedMany.mockReset();
    generateText.mockReset();
});

describe("compression after extraction", () => {
    it("is scheduled as its own job for the saved memories' thread", async () => {
        expect.assertions(3);

        await extract();

        const memories = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());
        const jobs = harness.scheduler.list().filter((job) => job.args.threadId === threadId);

        expect(memories).toHaveLength(1);
        expect(jobs).toHaveLength(1);
        expect(jobs[0]?.args).toMatchObject({ threadId, userId: USER });
    });

    it("carries the space the run resolved to the job, which runs where the chat may not be", async () => {
        expect.assertions(1);

        await extract({ organizationId: "org-1", policyUserId: "owner" });

        const job = harness.scheduler.list().find((entry) => entry.args.threadId === threadId);

        expect(job?.args).toMatchObject({ organizationId: "org-1", policyUserId: "owner", threadId, userId: USER });
    });

    it("schedules nothing when no memory was saved", async () => {
        expect.assertions(1);

        generateText.mockResolvedValue({ output: { facts: [] } });

        await extract();

        expect(harness.scheduler.list()).toHaveLength(0);
    });
});

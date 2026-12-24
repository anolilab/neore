/**
 * `POST /chat` with `fresh: true` through the real path: the router, `runChatStart`, the context reset and the database,
 * with only the agent run (the jobs queue) replaced. The reset lands before the prompt, once per send, and a send it
 * refuses saves nothing and costs nothing.
 */
import { lunoraTest } from "@lunora/testing";
import { Hono } from "hono";
import type { LunoraHttpEnv } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const registry = vi.hoisted(() => new Map<string, unknown>());
const queue = vi.hoisted(() => {
    return { run: async (_args: Record<string, unknown>) => {} };
});

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});
// `user` is a `.global()` (D1) table the in-memory harness cannot write.
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId, isAnonymous: false };
        },
    };
});
vi.mock("../auth/lib/helper", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/helper")>()),
        getCurrentUserInternal: async () => {
            return { _id: "owner", isAnonymous: false };
        },
    };
});
vi.mock("../lib/http-shard", () => {
    return {
        inShard: async (ctx: unknown, _shardKey: string, handler: (ctx: unknown) => Promise<unknown>) => await handler(ctx),
        shardContext: (ctx: unknown) => ctx,
    };
});
vi.mock("../lib/job-queue", () => {
    return {
        enqueueJob: async (_ref: unknown, args: Record<string, unknown>) => {
            await queue.run(args);
        },
    };
});
vi.mock("../lib/http-scheduler", () => {
    return {
        httpScheduler: () => {
            return { runAfter: async () => {} };
        },
    };
});

const { registerModule } = await import("../../test/registered-api");
const { default: schema } = await import("../schema");
const { isContextResetRow } = await import("../agent/context-reset-shape");
const { createRatelimit } = await import("../lib/rate-limiter");
const { createPublicApiRouter } = await import("./router");
const { addChunk } = await import("../chat/streaming/persistent/library");

registerModule(registry, "agent_messages", await import("../agent/messages"));
registerModule(registry, "agent_sharing", await import("../agent/sharing"));
registerModule(registry, "agent_threads", await import("../agent/threads"));
registerModule(registry, "auth_functions", await import("../auth/functions"));
registerModule(registry, "chat_context_reset", await import("../chat/context-reset"));
registerModule(registry, "chat_daily_charge", await import("../chat/daily-charge"));
registerModule(registry, "source_control_pr_watch_wake_lease", await import("../source-control/pr-watch-wake-lease"));
registerModule(registry, "chat_functions", await import("../chat/functions"));
registerModule(registry, "chat_pause_scope", await import("../chat/pause-scope"));
registerModule(registry, "chat_start_claim", await import("../chat/start-claim"));
registerModule(registry, "chat_streaming", await import("../chat/streaming"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_action_cache", await import("../lib/action-cache"));
registerModule(registry, "lib_claim_once", await import("../lib/claim-once"));
registerModule(registry, "lib_rate_limiter_mutations", await import("../lib/rate-limiter-mutations"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

let harness: ReturnType<typeof lunoraTest>;

const run = async (reference: never, args: never) => await harness.run(async (ctx: any) => await ctx.runMutation(reference, args));
const read = async (reference: never, args: never) => await harness.run(async (ctx: any) => await ctx.runQuery(reference, args));

const dailyRemaining = async (): Promise<number> => {
    const { remaining } = (await harness.run(async (ctx: any) => await createRatelimit("chat/dailyText:free", ctx.db as never).getRemaining("owner"))) as {
        remaining: number;
    };

    return remaining;
};

const postChat = async (body: Record<string, unknown>) => {
    const ctx = {
        auth: {
            getIdentity: async () => {
                return { apiKeyId: "key1", apiKeyScopes: { chat: ["write"] }, authMethod: "api_key" };
            },
            userId: "owner",
        },
        runAction: async () => {
            throw new Error("no actions here");
        },
        runMutation: run,
        runQuery: read,
    };
    const app = new Hono<LunoraHttpEnv>();

    app.use("*", async (c, next) => {
        (c as unknown as { set: (key: string, value: unknown) => void }).set("lunora", ctx);
        await next();
    });
    app.route("/api/v1", createPublicApiRouter());

    const response = await app.request("https://api.example/api/v1/chat", {
        body: JSON.stringify(body),
        headers: { Authorization: "Bearer nk_test", "Content-Type": "application/json" },
        method: "POST",
    });

    return { json: (await response.json()) as any, status: response.status };
};

/** The thread's rows as written: a context reset as `reset`, a prompt as its text. */
const transcript = async (threadId: string): Promise<string[]> =>
    await harness.run(async (ctx: any) => {
        const rows = await ctx.db.query("messages").collect();

        return rows
            .filter((row: any) => row.threadId === threadId)
            .toSorted((a: any, b: any) => a.order - b.order || a.stepOrder - b.stepOrder)
            .map((row: any) => (isContextResetRow(row) ? "reset" : row.text));
    });

const startThread = async (): Promise<string> => {
    const started = await postChat({ prompt: "first" });

    expect(started.status).toBe(202);

    return started.json.threadId;
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    vi.stubEnv("LLM_GATEWAY_SIGNING_SECRET", "secret");
    queue.run = async (args) => {
        await harness.run(async (ctx: any) => await ctx.runMutation(addChunk, { final: true, streamId: args["streamId"] as never, text: "Mock reply" }));
    };
    await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "O", updatedAt: 0 }),
    );
});

afterEach(() => {
    vi.unstubAllEnvs();
    harness.close();
});

describe("POST /chat with fresh: true", () => {
    it("clears the thread's context before it saves the prompt, keeping the earlier messages", async () => {
        const threadId = await startThread();
        const sent = await postChat({ fresh: true, prompt: "second", threadId });

        expect(sent.status).toBe(202);
        expect(await transcript(threadId)).toStrictEqual(["first", "reset", "second"]);

        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));

        expect(thread.hasContextReset).toBe(true);
    });

    it("clears nothing without it, or when it is false", async () => {
        const threadId = await startThread();

        await postChat({ prompt: "second", threadId });
        await postChat({ fresh: false, prompt: "third", threadId });

        expect(await transcript(threadId)).toStrictEqual(["first", "second", "third"]);
    });

    it("is a plain send on a new thread", async () => {
        const started = await postChat({ fresh: true, prompt: "first" });

        expect(started.status).toBe(202);
        expect(await transcript(started.json.threadId)).toStrictEqual(["first"]);
    });

    it("clears once for a send retried with its clientMessageId, and reads another `fresh` under that id as another send", async () => {
        const threadId = await startThread();
        const body = { clientMessageId: "fresh-1", fresh: true, prompt: "second", threadId };

        await postChat(body);

        const retry = await postChat(body);
        const changed = await postChat({ ...body, fresh: false });

        expect(retry.status).toBe(200);
        expect(retry.json).toMatchObject({ duplicate: true });
        expect(changed.status).toBe(422);
        expect(await transcript(threadId)).toStrictEqual(["first", "reset", "second"]);
    });

    it("answers 409 while a reply is running, saving and charging nothing", async () => {
        queue.run = async () => {};

        const threadId = await startThread();
        const before = await dailyRemaining();
        const refused = await postChat({ clientMessageId: "fresh-busy", fresh: true, prompt: "second", threadId });

        expect(refused.status).toBe(409);
        expect(refused.json.error).toMatchObject({ code: "conflict", message: expect.stringContaining("Wait for the reply to finish") });
        expect(await transcript(threadId)).toStrictEqual(["first"]);
        expect(await dailyRemaining()).toBe(before);
    });

    it("answers 400 for a group chat, which has no single context, saving and charging nothing", async () => {
        const threadId = await startThread();

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { groupChat: { mode: "supervisor", participants: [] } }));

        const before = await dailyRemaining();
        const refused = await postChat({ fresh: true, prompt: "second", threadId });

        expect(refused.status).toBe(400);
        expect(refused.json.error).toMatchObject({ code: "invalid_request" });
        expect(await transcript(threadId)).toStrictEqual(["first"]);
        expect(await dailyRemaining()).toBe(before);
    });

    it("answers 403 for a chat shared with the key's owner, whose context only its owner clears", async () => {
        const threadId = await startThread();

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { userId: "someone-else" });
            await ctx.db.insert("threadAccess", {
                grantedAt: 1,
                grantedBy: "someone-else",
                ownerId: "someone-else",
                permission: "write",
                threadId,
                userId: "owner",
            });
        });

        const refused = await postChat({ fresh: true, prompt: "second", threadId });

        expect(refused.status).toBe(403);
        expect(refused.json.error).toMatchObject({ code: "forbidden" });
        expect(await transcript(threadId)).toStrictEqual(["first"]);
    });
});

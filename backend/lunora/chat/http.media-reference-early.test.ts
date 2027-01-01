/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * `/chat/start` refuses a media request whose `msg:` reference the server will refuse at `/chat/media`, before the prompt is saved:
 * the person would otherwise be left with a saved prompt and no reply. The same resolver answers both, with the same 404 and no
 * side effect (nothing saved, nothing charged).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});
// `user` is a `.global()` table the in-memory harness cannot write: the account is looked up here.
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

vi.mock("../lib/http-scheduler", () => {
    return {
        httpScheduler: () => {
            return { runAfter: async () => undefined };
        },
    };
});
vi.mock("../lib/job-queue", () => {
    return { enqueueJob: vi.fn(async () => undefined) };
});
vi.mock("../lib/thread-shard", () => {
    return { threadShardFor: async () => "shard" };
});
vi.mock("../lib/http-shard", () => {
    return { inShard: async (ctx: unknown, _shardKey: string, handler: (ctx: unknown) => Promise<unknown>) => await handler(ctx) };
});

const { registerModule } = await import("../../test/registered-api");
const { default: schema } = await import("../schema");
const { runChatStart } = await import("./http");

registerModule(registry, "agent_sharing", await import("../agent/sharing"));
registerModule(registry, "agent_threads", await import("../agent/threads"));
registerModule(registry, "chat_functions", await import("./functions"));
registerModule(registry, "chat_pause_scope", await import("./pause-scope"));
registerModule(registry, "chat_reference_message", await import("./reference-message"));
registerModule(registry, "chat_start_claim", await import("./start-claim"));
registerModule(registry, "chat_streaming", await import("./streaming"));
registerModule(registry, "sub_agents_functions", await import("../sub-agents/functions"));
registerModule(registry, "agent_messages", await import("../agent/messages"));
registerModule(registry, "lib_rate_limiter_mutations", await import("../lib/rate-limiter-mutations"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

const KEY = "agent-files/aaaa/00000000-0000-4000-8000-000000000001";
const SIGNED_URL = "https://files.example.test/signed-from-key.png";
const IMAGE_MODEL = "fal-ai/flux-schnell";

let harness: ReturnType<typeof lunoraTest>;

const httpContext = () => {
    const runners = {
        // The prompt check of a media send (`lib/media-prompt-safety.ts`): clean here.
        runAction: async () => {
            return { verdict: "clean" };
        },
        runMutation: async (ref: never, args: never) => await harness.run(async (ctx: any) => await ctx.runMutation(ref, args)),
        runQuery: async (ref: never, args: never) => {
            const name = (ref as { __lunoraRef?: string }).__lunoraRef;

            if (name === "source_control_pr_watch_wake_lease:wakeLeaseHeldFor") {
                return false;
            }

            return name === "auth_session_organization:getSessionOrganizationForCap"
                ? { organizationId: null }
                : await harness.run(async (ctx: any) => await ctx.runQuery(ref, args));
        },
    };

    return {
        ...runners,
        auth: {
            getIdentity: async () => {
                return { sessionId: "session-1" };
            },
            userId: "owner",
        },
        forShard: () => runners,
        storage: { getSignedUrl: async () => SIGNED_URL },
    } as never;
};

const insertThread = async () =>
    (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "t", userId: "owner" }))) as string;

/** A finished reply of the thread holding one stored image, which a `msg:<id>:0` reference may name. */
const insertImageReply = async (threadId: string): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const fileId = await ctx.db.insert("chatFiles", {
            hash: KEY,
            lastTouchedAt: 1,
            mediaType: "image/png",
            nsfwStatus: "safe",
            refcount: 1,
            storageId: KEY,
        });

        return (await ctx.db.insert("messages", {
            fileIds: [fileId],
            message: { content: [{ data: `storage:${KEY}`, mediaType: "image/png", type: "file" }], role: "assistant" },
            order: 1,
            status: "success",
            stepOrder: 1,
            threadId,
            tool: false,
            userId: "owner",
        })) as string;
    });

const messageCount = async (threadId: string): Promise<number> =>
    (await harness.run(async (ctx: any) => (await ctx.db.messages.findMany({ where: { threadId } })).page.length)) as number;

const start = async (threadId: string, referenceIds: string[], referenceImages: string[]) =>
    await runChatStart(httpContext(), { model: IMAGE_MODEL, prompt: "a cat", referenceIds, referenceImages, threadId }, "secret");

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("/chat/start with an image reference of the chat's own", () => {
    it("answers 404 and saves no prompt when the reference names a message that is not there", async () => {
        const threadId = await insertThread();
        const response = await start(threadId, ["msg:k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r:0"], ["https://attacker.example.test/x.png"]);

        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toMatchObject({ error: "File not found" });
        expect(await messageCount(threadId)).toBe(0);
    });

    it("answers 404 for reference ids that come with no images, saving nothing", async () => {
        const threadId = await insertThread();
        const response = await runChatStart(
            httpContext(),
            { model: IMAGE_MODEL, prompt: "a cat", referenceIds: ["msg:k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r:0"], threadId },
            "secret",
        );

        expect(response.status).toBe(404);
        expect(await messageCount(threadId)).toBe(0);
    });

    it("answers 404 for the same image named twice, and for a reference sent to a new chat, before saving anything", async () => {
        const threadId = await insertThread();
        const replyId = await insertImageReply(threadId);
        const twice = await start(threadId, [`msg:${replyId}:0`, `msg:${replyId}:0`], ["u", "u"]);
        const newChat = await runChatStart(
            httpContext(),
            { model: IMAGE_MODEL, prompt: "a cat", referenceIds: [`msg:${replyId}:0`], referenceImages: ["u"] },
            "secret",
        );

        expect(twice.status).toBe(404);
        expect(newChat.status).toBe(404);
        expect(await messageCount(threadId)).toBe(1);
    });

    it("lets a reference the server accepts through to the save, and the reply is the media kick-off", async () => {
        const threadId = await insertThread();
        const replyId = await insertImageReply(threadId);
        const response = await start(threadId, [`msg:${replyId}:0`], ["https://attacker.example.test/x.png"]);

        expect(response.status).toBe(200);
        expect(await messageCount(threadId)).toBe(2);
        await expect(response.json()).resolves.toMatchObject({ contentType: "image", streamingConfig: { referenceIds: [`msg:${replyId}:0`] } });
    });
});

describe("/chat/start retried with a client id after its reference was deleted", () => {
    it("is answered as the saved send it is, not refused for a reference its first try already checked", async () => {
        const threadId = await insertThread();
        const replyId = await insertImageReply(threadId);
        const body = { clientMessageId: "client-1", model: IMAGE_MODEL, prompt: "a cat", referenceIds: [`msg:${replyId}:0`], referenceImages: ["u"], threadId };
        const first = await runChatStart(httpContext(), body, "secret");

        expect(first.status).toBe(200);

        await harness.run(async (ctx: any) => await ctx.db.delete("messages", replyId as never));

        const retry = await runChatStart(httpContext(), body, "secret");

        expect(retry.status).toBe(200);
        await expect(retry.json()).resolves.toMatchObject({ duplicate: true });
        expect(await messageCount(threadId)).toBe(1);
    });

    it("still refuses a FRESH send whose reference is gone", async () => {
        const threadId = await insertThread();
        const response = await runChatStart(
            httpContext(),
            {
                clientMessageId: "client-2",
                model: IMAGE_MODEL,
                prompt: "a cat",
                referenceIds: ["msg:k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r:0"],
                referenceImages: ["u"],
                threadId,
            },
            "secret",
        );

        expect(response.status).toBe(404);
    });
});

describe("/chat/start with a model that makes no chat reply", () => {
    it.each(["fal-ai/whisper", "fal-ai/minimax/speech-02-hd"])("answers 400 with its reason for %s, not a server error", async (model) => {
        const threadId = await insertThread();
        const response = await runChatStart(httpContext(), { model, prompt: "hello", threadId }, "secret");

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ error: "MODEL_NOT_A_CHAT_MODEL" });
        expect(await messageCount(threadId)).toBe(0);
    });
});

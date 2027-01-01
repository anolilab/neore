/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * `/chat/start` checks the text of an image or video send with the gateway's prompt check (`lib/media-prompt-safety.ts`) before anything is
 * claimed, saved or charged, because the provider's own client takes that text and no model call carries it to the gateway. A flagged
 * prompt or negative prompt is the text path's 400 `BANNED_CONTENT`; a check that cannot be made refuses the send, retryably (fail closed).
 * A text send, and an image send with no prompt, ask nothing.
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

// An attached document's text, as `getFile` reads it: the test's own, so a send can carry a document with a listed word in it.
const attached = vi.hoisted(() => {
    return { extractedText: "a clean document" };
});

vi.mock("../agent/client", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../agent/client")>()),
        getFile: async () => {
            return { extractedText: attached.extractedText, file: { filename: "notes.txt" }, filePart: {}, imagePart: undefined };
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
registerModule(registry, "bots_functions", await import("../bots/functions"));
registerModule(registry, "chat_functions", await import("./functions"));
registerModule(registry, "chat_pause_scope", await import("./pause-scope"));
registerModule(registry, "chat_reference_message", await import("./reference-message"));
registerModule(registry, "chat_start_claim", await import("./start-claim"));
registerModule(registry, "chat_streaming", await import("./streaming"));
registerModule(registry, "sub_agents_functions", await import("../sub-agents/functions"));
registerModule(registry, "agent_messages", await import("../agent/messages"));
registerModule(registry, "lib_rate_limiter_mutations", await import("../lib/rate-limiter-mutations"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

const IMAGE_MODEL = "fal-ai/flux-schnell";
const TEXT_MODEL = "openai/gpt-4o-mini";
const BOGUS_REFERENCE = "msg:k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r:0";

let harness: ReturnType<typeof lunoraTest>;

const check = vi.hoisted(() => {
    return { answer: { verdict: "clean" } as Record<string, unknown>, asked: [] as unknown[], mutations: 0 };
});

const httpContext = () => {
    const runners = {
        runAction: async (_ref: never, args: unknown) => {
            check.asked.push(args);

            return check.answer;
        },
        runMutation: async (ref: never, args: never) => {
            const name = (ref as { __lunoraRef?: string }).__lunoraRef;

            // The attach claim of a file, which the harness has no file rows for: held, then ended, without counting as a charge or a save.
            if (name === "agent_files:beginFileAttach") {
                return { claimedAt: Date.now(), gated: [] };
            }

            if (name === "agent_files:endFileAttach") {
                return null;
            }

            check.mutations += 1;

            return await harness.run(async (ctx: any) => await ctx.runMutation(ref, args));
        },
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
        storage: { getSignedUrl: async () => "https://files.example.test/signed-from-key.png" },
    } as never;
};

const count = async (table: string): Promise<number> =>
    (await harness.run(async (ctx: any) => (await ctx.db[table].findMany({ where: {} })).page.length)) as number;

/** Everything a send leaves behind when it goes on: threads, messages and the `clientMessageId` claim. */
const leftBehind = async () => {
    return { claims: await count("idempotencyClaims"), messages: await count("messages"), threads: await count("threads") };
};

const NOTHING = { claims: 0, messages: 0, threads: 0 };

const start = async (body: Record<string, unknown>) => await runChatStart(httpContext(), { model: IMAGE_MODEL, ...body } as never, "secret");

beforeEach(() => {
    harness = lunoraTest(schema as never);
    check.answer = { verdict: "clean" };
    check.asked = [];
    check.mutations = 0;
});

afterEach(() => {
    harness.close();
});

describe("/chat/start with a flagged media prompt", () => {
    it.each([
        ["prompt", { prompt: "a cat, damn it" }],
        ["negative prompt", { negativePrompt: "damn", prompt: "a cat" }],
    ])("refuses a flagged %s as the text path does, saving, claiming and charging nothing", async (_name, body) => {
        check.answer = { message: "Not allowed.", verdict: "flagged" };

        const response = await start({ clientMessageId: "client-1", ...body });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: "BANNED_CONTENT", message: "Not allowed." });
        expect(await leftBehind()).toEqual(NOTHING);
        expect(check.mutations).toBe(0);
    });

    it("refuses before the reference resolver runs: a flagged prompt with a reference that does not exist is BANNED_CONTENT, not 404", async () => {
        check.answer = { verdict: "flagged" };

        const response = await start({ prompt: "damn", referenceIds: [BOGUS_REFERENCE], referenceImages: ["u"] });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ error: "BANNED_CONTENT" });
    });

    it("asks about the prompt and the negative prompt together, and a clean answer goes on to the save", async () => {
        const response = await start({ negativePrompt: " blurry ", prompt: " a cat " });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ contentType: "image" });
        expect(check.asked).toEqual([{ texts: ["a cat", "blurry"] }]);
        expect((await leftBehind()).messages).toBeGreaterThan(0);
    });

    it("screens a video send the same way", async () => {
        check.answer = { verdict: "flagged" };

        const response = await start({ model: "fal-ai/mochi-v1", prompt: "damn" });

        expect(response.status).toBe(400);
        expect(await leftBehind()).toEqual(NOTHING);
    });
});

describe("/chat/start with a document attached to a media send", () => {
    const DOCUMENT_ID = "k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r";

    beforeEach(() => {
        attached.extractedText = "a clean document";
    });

    it("screens the document's text, which the job sends with the prompt: a flagged one refuses the send, with nothing saved or charged", async () => {
        attached.extractedText = "damn it all";
        check.answer = { message: "Not allowed.", verdict: "flagged" };

        const response = await start({ fileIds: [DOCUMENT_ID] });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: "BANNED_CONTENT", message: "Not allowed." });
        expect(check.asked).toEqual([{ texts: ["damn it all"] }]);
        expect(await leftBehind()).toEqual(NOTHING);
    });

    it("asks about a clean document too and does not refuse it (the save then needs a real file row, which the harness has none of)", async () => {
        // The send goes on past the check to the save, which the stubbed file cannot satisfy: that failure is the proof it was not refused.
        const response = await start({ fileIds: [DOCUMENT_ID], prompt: "a cat" }).catch((error: unknown) => error);

        expect(response).not.toBeInstanceOf(Response);
        expect(check.asked).toEqual([{ texts: ["a cat"] }, { texts: ["a clean document"] }]);
    });

    it("asks nothing about a document for a text send", async () => {
        check.answer = { verdict: "flagged" };

        await start({ fileIds: [DOCUMENT_ID], model: TEXT_MODEL, prompt: "hello" }).catch(() => undefined);

        expect(check.asked).toEqual([]);
    });
});

describe("/chat/start when the prompt check cannot be made", () => {
    it("fails closed: a retryable 503, with nothing saved, claimed or charged", async () => {
        check.answer = { verdict: "unavailable" };

        const response = await start({ clientMessageId: "client-1", prompt: "a cat" });

        expect(response.status).toBe(503);
        expect(response.headers.get("Retry-After")).not.toBeNull();
        await expect(response.json()).resolves.toMatchObject({ error: "PROMPT_CHECK_UNAVAILABLE" });
        expect(await leftBehind()).toEqual(NOTHING);
        expect(check.mutations).toBe(0);
    });
});

describe("/chat/start sends that have nothing to check", () => {
    it("asks nothing for an image sent with no prompt", async () => {
        const response = await start({});

        expect(response.status).toBe(200);
        expect(check.asked).toEqual([]);
    });

    it("asks nothing for a text send: its text reaches the gateway's check on the model call", async () => {
        check.answer = { verdict: "flagged" };

        await start({ model: TEXT_MODEL, prompt: "damn" }).catch(() => undefined);

        expect(check.asked).toEqual([]);
    });
});

describe("/chat/start with a paused media send", () => {
    const pauseEverything = async (userId: string) =>
        await harness.run(async (ctx: any) => await ctx.db.insert("aiUserPreferences", { pausedAllAt: 1, userId }));

    it.each([
        ["a prompt", { prompt: "damn" }],
        ["an attached document", { fileIds: ["k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r"] }],
    ])("answers PAUSED for %s without asking the model, leaving nothing behind", async (_name, body) => {
        attached.extractedText = "damn";
        check.answer = { verdict: "flagged" };
        await pauseEverything("owner");

        const response = await start({ clientMessageId: "client-1", ...body });

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toMatchObject({ code: "PAUSED" });
        expect(check.asked).toEqual([]);
        expect(await leftBehind()).toEqual(NOTHING);
    });

    it("tells a stranger to a thread nothing of its owner's pause, and asks nothing about their prompt", async () => {
        const threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", userId: "someone-else" }));

        await pauseEverything("someone-else");

        const response = await start({ prompt: "damn", threadId });

        expect(response.status).toBe(404);
        expect(check.asked).toEqual([]);
    });
});

describe("/chat/start regenerate in a chat whose bot the owner paused", () => {
    // The harness is one database, as the owner's shard is for a caller with read access: the thread is there, the caller does not own it.
    const regenerate = async (ownerId: string) => {
        const { parentId, threadId } = await harness.run(async (ctx: any) => {
            const botId = await ctx.db.insert("bots", {
                computerEnabled: false,
                createdAt: 1,
                instructions: "",
                model: TEXT_MODEL,
                name: "b",
                pausedAt: 1,
                updatedAt: 1,
                userId: ownerId,
            });
            const thread = await ctx.db.insert("threads", { botId, status: "active", userId: ownerId });

            return { parentId: "k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r", threadId: thread };
        });
        const response = await start({ model: TEXT_MODEL, parentId, regenerate: true, threadId });

        return { body: (await response.json()) as Record<string, unknown>, status: response.status };
    };

    it("tells a caller who does not own the chat nothing of the pause", async () => {
        await expect(regenerate("someone-else")).resolves.toEqual({ body: { error: "Invalid regenerate target" }, status: 400 });
    });

    it("still refuses the owner's own regenerate as paused", async () => {
        await expect(regenerate("owner")).resolves.toMatchObject({ body: { code: "PAUSED" }, status: 409 });
    });
});

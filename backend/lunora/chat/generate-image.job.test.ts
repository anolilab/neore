/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * The media jobs (`generateImage`, and `generateVideo` for the video case) driven end to end against the in-memory shard. Real: the agent
 * `getAgent` builds for a fal media model, the rows it saves, the reference recheck (`referencesStillHeld`, `holdReferenceChatOnShard`,
 * `renewReferenceChatOnShard`, `endThreadAttach`, `messageReferenceKeys`), the byte read through `readStoredObject`, Stop
 * (`recordMediaStop`, `stoppedMediaSince`), the refund (`refundDailyUnits` to the rate limiter's own counter), and the clock, pinned.
 *
 * Stubbed, and only these: the provider's call (`ai`'s `generateImage`); `getAgentForUser` (it adds the user's preferences; here it builds the
 * same agent with `getAgent` and can fail a save once, to test the refund); `mediaMaskFor`, `assertPaidModel` and the video plan read
 * (`readRunPlan`), which read account tables the harness has no rows for, and each can run a hook (to stop a run at that step);
 * `threadShardFor` and `callOnShard` (one harness stands for every shard); `storeFile` (writes a `chatFiles` row, no R2); the scheduler and the
 * store's `download` (a map of objects). Refunds are counted by wrapping the context's `runMutation`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { NO_SERVICE_FETCH } from "../lib/services";
import { endThreadAttach } from "../agent/file-attach-thread";
import { createRatelimit } from "../lib/rate-limiter";
import { applyRateLimit } from "../lib/rate-limiter-mutations";
import { refundDailyCharge } from "./daily-charge";
import { failAbandonedMediaJob } from "./media-abandon";
import { claimMediaRefund, MEDIA_REFUND_RETRY_DELAYS_MS, refundLapsedMediaRun, retryMediaRefund } from "./media-refund";
import { recordMediaStop } from "./media-stop";
import { holdReferenceChatOnShard, renewReferenceChatOnShard } from "./reference-gate";

const registry = vi.hoisted(() => new Map<string, unknown>());

const state = vi.hoisted(() => {
    return {
        /** The video run's plan read answers an administrator (a paid-model gate the harness has no account rows for). */
        admin: false,
        /** What the provider's call receives, in order. */
        calls: [] as Record<string, any>[],
        /** Objects the store was asked to delete, in order; `failDeletes` makes the next ones throw. */
        deletedObjects: [] as string[],
        /** What the store was asked for. */
        downloads: [] as string[],
        /** What `chatLogger.error` was told, in order. */
        errors: [] as unknown[][],
        failDeletes: 0,
        /** The next daily-limit refunds that throw (the units stay charged until a retry gives them back). */
        failRefunds: 0,
        /** The next saves of a Stopped reply that throw. */
        failStopSaves: 0,
        harness: undefined as any,
        /** What each read of the person's sensitive terms was asked with, in order. */
        maskCalls: [] as Record<string, unknown>[],
        objects: new Map<string, { bytes: Uint8Array; contentType: string }>(),
        /** Hooks: each runs inside the step it is named for. */
        onDownload: undefined as undefined | (() => Promise<void>),
        onMask: undefined as undefined | (() => Promise<void>),
        onPlan: undefined as undefined | (() => Promise<void>),
        onProvider: undefined as undefined | (() => Promise<void>),
        onStore: undefined as undefined | (() => Promise<void>),
        /** When set, the organization's model list refuses the model (what `assertOrganizationAllowsModel` throws then). */
        orgCalls: [] as unknown[],
        orgRefusal: undefined as undefined | Error,
        provider: undefined as undefined | (() => Promise<unknown>),
        /** How many times the daily-limit refund mutation ran. */
        refunds: 0,
        /** What the context's scheduler was asked to run, in order: `[delayMs, function ref, args]`. */
        scheduled: [] as [number, unknown, Record<string, any>][],
        /** What the speech provider's call received, in order. */
        speech: [] as Record<string, any>[],
        stored: 0,
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("ai", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("ai")>()),
        experimental_generateSpeech: async (options: Record<string, any>) => {
            state.speech.push(options);

            return { audio: { format: "mp3", mediaType: "audio/mpeg", uint8Array: new Uint8Array([1, 2, 3]) }, providerMetadata: {}, warnings: [] };
        },
        generateImage: async (options: Record<string, any>) => {
            state.calls.push(options);
            await state.onProvider?.();

            return (
                (await state.provider?.()) ?? { images: [{ mimeType: "image/png", uint8Array: new Uint8Array([9, 9, 9]) }], providerMetadata: {}, warnings: [] }
            );
        },
    };
});
vi.mock("./lib/thread-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/thread-helpers")>()),
        getAgentForUser: async (
            _context: unknown,
            _userId: string,
            model: string,
            _language?: string,
            _rules?: unknown,
            _billed?: string,
            { media }: { media?: boolean } = {},
        ) => {
            const { default: getAgent } = await import("./lib/get-agent");
            const agent = await getAgent(model, { gateway: NO_SERVICE_FETCH, media });
            const save = agent.saveMessage.bind(agent);

            agent.saveMessage = (async (context: unknown, args: { message?: { content?: { text?: string }[] } }) => {
                if (state.failStopSaves > 0 && args.message?.content?.[0]?.text === "Stopped") {
                    state.failStopSaves -= 1;

                    throw new Error("the save failed");
                }

                return await save(context as never, args as never);
            }) as typeof agent.saveMessage;

            return agent;
        },
    };
});
vi.mock("./lib/organization-model-list", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/organization-model-list")>()),
        assertOrganizationAllowsModel: async (_ctx: unknown, call: unknown) => {
            state.orgCalls.push(call);

            if (state.orgRefusal) {
                throw state.orgRefusal;
            }
        },
    };
});
vi.mock("./lib/sensitive-terms-read", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/sensitive-terms-read")>()),
        mediaMaskFor: async (_ctx: unknown, args: Record<string, unknown>) => {
            state.maskCalls.push(args);
            await state.onMask?.();

            return undefined;
        },
    };
});
vi.mock("./lib/enabled-model", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./lib/enabled-model")>()), assertPaidModel: async () => undefined };
});
vi.mock("./lib/agent-run", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/agent-run")>()),
        readRunPlan: async () => {
            await state.onPlan?.();

            return { isAdmin: state.admin, plan: "free" };
        },
    };
});
vi.mock("../lib/logger", async (importOriginal) => {
    const original = await importOriginal<typeof import("../lib/logger")>();

    return {
        ...original,
        chatLogger: {
            ...original.chatLogger,
            error: (...args: unknown[]) => {
                state.errors.push(args);
            },
        },
    };
});
vi.mock("../lib/thread-shard", () => {
    return { threadShardFor: async () => "shard" };
});
vi.mock("../agent/client", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../agent/client")>()),
        storeFile: async () => {
            state.stored += 1;
            await state.onStore?.();

            // As the real store writes it: its own per-upload key, and no message counts the row until a save attaches it.
            const storageId = `agent-files/${"b".repeat(64)}/00000000-0000-4000-8000-${String(state.stored).padStart(12, "0")}`;
            const fileId = (await state.harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("chatFiles", { hash: "b".repeat(64), lastTouchedAt: 1, mediaType: "image/png", refcount: 0, storageId }),
            )) as string;

            return {
                file: { fileId, storageId, url: "https://files.example.test/new.png" },
                filePart: { data: `storage:${storageId}`, mediaType: "image/png", type: "file" },
            };
        },
    };
});

// The queries and mutations a cross-shard call names run in the one harness here.
const MUTATIONS = new Set<unknown>([endThreadAttach, holdReferenceChatOnShard, renewReferenceChatOnShard]);

vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (reference: unknown, args: Record<string, unknown>) =>
            await state.harness.run(async (ctx: any) =>
                MUTATIONS.has(reference) ? await ctx.runMutation(reference, args) : await ctx.runQuery(reference, args),
            ),
    };
});

beforeAll(async () => {
    registerModule(registry, "chat_reference_message", await import("./reference-message"));
    registerModule(registry, "chat_reference_gate", await import("./reference-gate"));
    registerModule(registry, "agent_file_attach_thread", await import("../agent/file-attach-thread"));
    registerModule(registry, "agent_messages", await import("../agent/messages"));
    registerModule(registry, "agent_files", await import("../agent/files"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "chat_media_stop", await import("./media-stop"));
    registerModule(registry, "chat_media_refund", await import("./media-refund"));
    registerModule(registry, "chat_media_abandon", await import("./media-abandon"));
    registerModule(registry, "chat_daily_charge", await import("./daily-charge"));
    registerModule(registry, "lib_rate_limiter_mutations", await import("../lib/rate-limiter-mutations"));
    registerModule(registry, "chat_functions", await import("./functions"));
}, 60_000);

const OWNER = "image-owner";
const NOW = 1_800_000_000_000;
const KEY = "agent-files/aaaa/00000000-0000-4000-8000-000000000001";
const STORED_BYTES = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
const MODEL = "fal-ai/nano-banana";
const VIDEO_MODEL = "fal-ai/bytedance/seedance/v1.5/pro/text-to-video";
const CLIENT_URL = "https://attacker.example.test/not-ours.png";
const IMAGE_LIMIT = "chat/dailyImage:free";
const VIDEO_LIMIT = "chat/dailyVideo:free";
const AUDIO_LIMIT = "chat/dailyAudio:free";
const AUDIO_MODEL = "fal-ai/minimax/speech-02-hd";
/** The job's request was taken a second ago: a stop now is a stop of this run. */
const REQUESTED_AT = NOW - 1000;

let threadId: string;
let promptId: string;
let referenceMessageId: string;
let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => await harness.run(body);

const claimsOf = async (scope: string): Promise<number> =>
    await run(async (context) => (await context.db.idempotencyClaims.findMany({ where: { scope } })).page.length);

/** The chat files that exist and the object records still waiting for their delete. */
const fileRows = async (): Promise<{ files: any[]; pendingDeletes: any[] }> =>
    await run(async (context) => {
        return {
            files: (await context.db.chatFiles.findMany({})).page.filter((row: any) => row.storageId.startsWith(`agent-files/${"b".repeat(64)}/`)),
            pendingDeletes: (await context.db.chatFileObjectDeletes.findMany({})).page,
        };
    });

const heldChats = async (): Promise<number> => await claimsOf("file-attach-thread");

const messageRows = async (): Promise<any[]> =>
    await run(async (context) =>
        (await context.db.messages.findMany({ where: { threadId } })).page.filter(
            (row: any) => row.message?.role === "assistant" && row._id !== referenceMessageId,
        ),
    );

/** Takes `count` units of the day's allowance the way `/chat/media` does, and returns what it hands the job as the receipt. */
const charge = async (key: string, count: number) => {
    const taken = (await run(async (context) => await context.runMutation(applyRateLimit as never, { count, identifier: OWNER, key }))) as {
        ok: boolean;
        windowStart: number;
    };

    expect(taken.ok).toBe(true);

    return { count, key, windowStart: taken.windowStart };
};

/** What is left of the day's allowance, read from the limiter itself. */
const unitsLeft = async (key: string): Promise<number> =>
    ((await run(async (context) => await createRatelimit(key as never, context.db as never).getRemaining(OWNER))) as { remaining: number }).remaining;

/** Stop as the mutation does it: the claim and the pending rows, in one transaction. */
const stopNow = async (userId = OWNER): Promise<void> => {
    await run(async (context) => await context.runMutation(recordMediaStop as never, { threadId, userId }));
};

const fakeContext = () => {
    return {
        log: { event: vi.fn() },
        runAction: async () => {
            throw new Error("no actions here");
        },
        runMutation: async (reference: never, args: never) => {
            if ((reference as unknown) === refundDailyCharge) {
                if (state.failRefunds > 0) {
                    state.failRefunds -= 1;

                    throw new Error("the limiter is down");
                }

                state.refunds += 1;
            }

            return await run(async (context) => await context.runMutation(reference, args));
        },
        runQuery: async (reference: never, args: never) => await run(async (context) => await context.runQuery(reference, args)),
        scheduler: {
            runAfter: vi.fn(async (delayMs: number, reference: unknown, args: Record<string, any>) => {
                state.scheduled.push([delayMs, reference, args]);
            }),
        },
        storage: {
            delete: async (key: string) => {
                if (state.failDeletes > 0) {
                    state.failDeletes -= 1;

                    throw new Error("the store is down");
                }

                state.deletedObjects.push(key);
            },
            download: async (key: string) => {
                state.downloads.push(key);
                await state.onDownload?.();

                const object = state.objects.get(key);

                return object
                    ? {
                          body: new Blob([new Uint8Array(object.bytes).buffer as ArrayBuffer]).stream(),
                          httpMetadata: { contentType: object.contentType },
                          size: object.bytes.length,
                      }
                    : null;
            },
        },
    };
};

const generate = async (args: Record<string, unknown> = {}) => {
    const { generateImage } = await import("./functions");

    return await (generateImage as unknown as { handler: (context: unknown, args: unknown) => Promise<any> }).handler(fakeContext(), {
        imageSize: "1:1",
        jobId: "job-1",
        model: MODEL,
        numImages: 2,
        prompt: "a cat",
        promptMessageId: promptId,
        threadId,
        userId: OWNER,
        ...args,
    });
};

const generateVideo = async (args: Record<string, unknown> = {}) => {
    const { generateVideo: job } = await import("./functions");

    return await (job as unknown as { handler: (context: unknown, args: unknown) => Promise<any> }).handler(fakeContext(), {
        jobId: "job-v",
        model: VIDEO_MODEL,
        prompt: "a cat",
        promptMessageId: promptId,
        threadId,
        userId: OWNER,
        ...args,
    });
};

const generateAudio = async (args: Record<string, unknown> = {}) => {
    const { generateAudio: job } = await import("./functions");

    return await (job as unknown as { handler: (context: unknown, args: unknown) => Promise<any> }).handler(fakeContext(), {
        jobId: "job-a",
        model: AUDIO_MODEL,
        prompt: "a cat",
        promptMessageId: promptId,
        threadId,
        userId: OWNER,
        ...args,
    });
};

const withReference = (extra: Record<string, unknown> = {}) => {
    return {
        referenceCheckedAt: 10,
        referenceIds: [`msg:${referenceMessageId}:0`],
        referenceImages: ["https://files.example.test/signed-by-the-request.png"],
        ...extra,
    };
};

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    harness = lunoraTest(schema as never);
    state.harness = harness;
    state.calls = [];
    state.downloads = [];
    state.admin = false;
    state.deletedObjects = [];
    state.failDeletes = 0;
    state.errors = [];
    state.failRefunds = 0;
    state.scheduled = [];
    state.failStopSaves = 0;
    state.orgRefusal = undefined;
    state.orgCalls = [];
    state.maskCalls = [];
    state.objects = new Map([[KEY, { bytes: STORED_BYTES, contentType: "image/png" }]]);
    state.onDownload = undefined;
    state.onMask = undefined;
    state.onPlan = undefined;
    state.onProvider = undefined;
    state.onStore = undefined;
    state.provider = undefined;
    state.refunds = 0;
    state.speech = [];
    state.stored = 0;
    threadId = await run(async (context) => await context.db.insert("threads", { model: MODEL, status: "active", title: "t", userId: OWNER }));
    promptId = await run(
        async (context) =>
            await context.db.insert("messages", {
                message: { content: "a cat", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                text: "a cat",
                threadId,
                tool: false,
                userId: OWNER,
            }),
    );
    referenceMessageId = await run(async (context) => {
        const fileId = await context.db.insert("chatFiles", {
            hash: KEY,
            lastTouchedAt: 1,
            mediaType: "image/png",
            nsfwStatus: "safe",
            refcount: 1,
            storageId: KEY,
        });

        return await context.db.insert("messages", {
            fileIds: [fileId],
            message: { content: [{ data: `storage:${KEY}`, mediaType: "image/png", type: "file" }], role: "assistant" },
            order: 1,
            status: "success",
            stepOrder: 1,
            threadId,
            tool: false,
            userId: OWNER,
        });
    });
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
});

describe("generateImage with a fal image model", () => {
    it("builds its agent (the model has no chat model), calls the provider once and saves the result over the pending row", async () => {
        const result = await generate();

        expect(state.calls).toHaveLength(1);
        expect(result.assets).toHaveLength(1);

        const [row] = await messageRows();

        expect(row.status).toBe("success");
        expect(row.fileIds).toHaveLength(1);
    });

    it("sends a reference and a negative prompt under the registry's provider name, which the client's own `fal.image` is not", async () => {
        await generate({ negativePrompt: "blur", ...withReference() });

        expect(state.calls[0]?.providerOptions).toMatchObject({ fal: { negative_prompt: "blur" } });
        expect(state.calls[0]?.providerOptions.fal).toHaveProperty("image_url");
    });

    it("records on the pending row how many images the run asked for, and who started a run Stop can end", async () => {
        const stamps: unknown[] = [];
        let running = "job-1";

        state.onProvider = async () => {
            stamps.push((await messageRows()).find((row) => row.providerMetadata?.neoreJob?.jobId === running)?.providerMetadata);
        };

        await generate({ numImages: 3, requestedAt: REQUESTED_AT });

        running = "job-2";
        await generate({ jobId: "job-2", numImages: 2 });

        expect(stamps[0]).toMatchObject({ neoreJob: { jobId: "job-1" }, neoreMedia: { numImages: 3, runBy: OWNER } });
        // A tool's or a workflow's run carries no request time: no author, so Stop never matches its row.
        expect(stamps[1]).toMatchObject({ neoreJob: { jobId: "job-2" }, neoreMedia: { numImages: 2 } });
        expect((stamps[1] as { neoreMedia: Record<string, unknown> }).neoreMedia).not.toHaveProperty("runBy");
    });
});

describe("an organization whose model list refuses the model", () => {
    it("makes no provider call, ends the reply failed and gives the units back", async () => {
        const { OrganizationModelPolicyError } = await import("./lib/policy-space");
        const receipt = await charge(IMAGE_LIMIT, 2);

        state.orgRefusal = new OrganizationModelPolicyError();

        // The error reaches the queue as the organization's policy refusal, not as a generic failure.
        await expect(generate({ charge: receipt, policyOrganizationId: "org-1" })).rejects.toBeInstanceOf(OrganizationModelPolicyError);

        expect(state.calls).toHaveLength(0);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);
        expect(state.refunds).toBe(1);
    });
});

describe("a request whose sign-in could not be placed", () => {
    it("hands the model check that fact, and nothing when the sign-in was placed", async () => {
        await generate({ policyOrganizationUnknown: true });
        await generate({ jobId: "job-2" });

        expect(state.orgCalls[0]).toMatchObject({ organizationUnknown: true, threadId: expect.any(String) });
        expect(state.orgCalls[1]).not.toHaveProperty("organizationUnknown");
    });
});

describe("a music run in a chat with no organization of its own", () => {
    it("reads the sensitive terms under the organization it was started in, so that organization's media lock applies", async () => {
        const { generateMusic } = await import("./functions");

        vi.stubEnv("FAL_API_KEY", "test");
        // Ends the run at this step: nothing is sent to the provider.
        state.onMask = async () => {
            throw new Error("terms unavailable");
        };

        await expect(
            (generateMusic as unknown as { handler: (context: unknown, args: unknown) => Promise<unknown> }).handler(fakeContext(), {
                model: "fal-ai/stable-audio-25",
                organizationId: "org-1",
                prompt: "a song",
                threadId,
                userId: OWNER,
            }),
        ).rejects.toThrow("terms unavailable");

        expect(state.maskCalls).toEqual([{ organizationId: "org-1", threadId, userId: OWNER }]);
    });
});

describe("the record of what a run was asked to do", () => {
    it("is stamped at the run's start with the model, the accepted reference ids and the settings, and survives the final save with no author", async () => {
        const stamps: unknown[] = [];

        state.onProvider = async () => {
            stamps.push((await messageRows())[0]?.providerMetadata);
        };

        await generate(withReference({ requestedAt: REQUESTED_AT, seed: 7 }));

        expect(stamps[0]).toMatchObject({
            neoreMedia: { aspectRatio: "1:1", model: MODEL, numImages: 2, referenceIds: [`msg:${referenceMessageId}:0`], runBy: OWNER, seed: 7 },
        });
        // No URL of a reference is ever recorded, only its id.
        expect(JSON.stringify(stamps[0])).not.toContain("signed-by-the-request");

        const [row] = await messageRows();

        expect(row.status).toBe("success");
        expect(row.providerMetadata.neoreMedia).toMatchObject({ aspectRatio: "1:1", model: MODEL, referenceIds: [`msg:${referenceMessageId}:0`], seed: 7 });
        expect(row.providerMetadata.neoreMedia).not.toHaveProperty("runBy");
    });

    it("records no references for a run that had none, and still records the model", async () => {
        await generate();

        const [row] = await messageRows();

        expect(row.providerMetadata.neoreMedia).toMatchObject({ model: MODEL });
        expect(row.providerMetadata.neoreMedia).not.toHaveProperty("referenceIds");
    });
});

describe("the job-time recheck of a reference", () => {
    it("hands the provider the stored object's own bytes, not the URL the request carried, and holds the chat only until the call is made", async () => {
        let heldDuringCall = 0;

        state.onProvider = async () => {
            heldDuringCall = await heldChats();
        };

        await generate(withReference({ referenceImages: [CLIENT_URL] }));

        const base64 = btoa(String.fromCodePoint(...STORED_BYTES));
        const { image_url: imageUrl } = state.calls[0]?.providerOptions.fal as { image_url: string };

        expect(state.downloads).toEqual([KEY]);
        expect(imageUrl).toBe(`data:image/png;base64,${base64}`);
        expect(JSON.stringify(state.calls)).not.toContain(CLIENT_URL);
        expect(heldDuringCall).toBe(1);
        expect(await heldChats()).toBe(0);
    });

    it("releases the hold when the provider fails, and the row ends failed with no author on it", async () => {
        state.provider = async () => {
            throw new Error("provider down");
        };

        await expect(generate(withReference({ requestedAt: REQUESTED_AT }))).rejects.toThrow("provider down");

        const [row] = await messageRows();

        expect(await heldChats()).toBe(0);
        expect(row.status).toBe("failed");
        expect(row.providerMetadata.neoreMedia).not.toHaveProperty("runBy");
    });

    it("releases the hold, taken before the step that fails, when the stored object is missing: the provider is never called", async () => {
        let heldWhenTheReadFailed = 0;

        state.objects.clear();
        state.onDownload = async () => {
            heldWhenTheReadFailed = await heldChats();
        };

        await expect(generate(withReference())).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("Stored object not found") });

        expect(heldWhenTheReadFailed).toBe(1);
        expect(state.calls).toHaveLength(0);
        expect(await heldChats()).toBe(0);
        expect((await messageRows())[0]?.status).toBe("failed");
    });

    it("refuses a chat locked after the request at the hold: no byte read, no provider call, nothing left held, the row failed", async () => {
        await run(async (context) => await context.db.patch("threads", threadId as never, { lockedAt: NOW + 50 }));

        await expect(generate(withReference({ referenceCheckedAt: 10 }))).rejects.toThrow("File not found");

        expect(state.calls).toHaveLength(0);
        expect(state.downloads).toHaveLength(0);
        expect(await heldChats()).toBe(0);
        expect((await messageRows())[0]?.status).toBe("failed");
    });

    it("refuses a caller whose grant to the chat is gone at the hold, whom no claim is taken for", async () => {
        await expect(generate(withReference({ userId: "grantee-without-a-grant" }))).rejects.toThrow("File not found");

        expect(state.calls).toHaveLength(0);
        expect(state.downloads).toHaveLength(0);
        expect(await heldChats()).toBe(0);
    });

    it("refuses a reference whose message was deleted after the request", async () => {
        await run(async (context) => await context.db.delete("messages", referenceMessageId as never));

        await expect(generate(withReference())).rejects.toThrow("File not found");

        expect(state.calls).toHaveLength(0);
        expect(await heldChats()).toBe(0);
    });
});

describe("Stop", () => {
    it("makes no provider call for a run stopped while it waited, saves it as Stopped with no author, and gives the units back", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        expect(await unitsLeft(IMAGE_LIMIT)).toBe(3);

        await stopNow();

        const result = await generate({ charge: receipt, requestedAt: REQUESTED_AT });

        expect(state.calls).toHaveLength(0);
        expect(state.stored).toBe(0);
        expect(result.assets).toEqual([]);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);
        expect(state.refunds).toBe(1);

        const [row] = await messageRows();

        expect(row.status).toBe("success");
        expect(row.text).toBe("Stopped");
        expect(row.providerMetadata).toMatchObject({ neoreMedia: { stopped: true } });
        expect(row.providerMetadata.neoreMedia).not.toHaveProperty("runBy");
    });

    it("drops the result of a run stopped during the provider's call: nothing stored, nothing shown, the units stay charged", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        state.onProvider = stopNow;

        const result = await generate({ charge: receipt, requestedAt: REQUESTED_AT });

        expect(state.calls).toHaveLength(1);
        expect(state.stored).toBe(0);
        expect(result.assets).toEqual([]);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(3);
        expect(state.refunds).toBe(0);

        const [row] = await messageRows();

        expect(row.text).toBe("Stopped");
        expect(row.fileIds ?? []).toEqual([]);
    });

    it("leaves Stopped on a row whose stop landed between the check after the provider and the save: the result is never written over it", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        // The check after the provider's call has passed; the stop is recorded while the result is being stored.
        state.onStore = stopNow;

        await generate({ charge: receipt, requestedAt: REQUESTED_AT });

        const [row] = await messageRows();

        expect(state.calls).toHaveLength(1);
        expect(row.text).toBe("Stopped");
        expect(row.providerMetadata).toMatchObject({ neoreMedia: { stopped: true } });
        expect(row.fileIds ?? []).toEqual([]);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(3);
    });

    it("takes back the file a late stop left unreferenced: no live chat file, its object deleted once", async () => {
        state.onStore = stopNow;

        const result = await generate({ requestedAt: REQUESTED_AT });

        expect(result.assets).toEqual([]);
        expect((await messageRows())[0]?.text).toBe("Stopped");
        expect(state.stored).toBe(1);

        const { files, pendingDeletes } = await fileRows();

        expect(files).toEqual([]);
        expect(pendingDeletes).toEqual([]);
        expect(state.deletedObjects).toHaveLength(1);
    });

    it("does not fail the job when the object delete fails: the record stays for the sweep and the run is still Stopped", async () => {
        state.onStore = stopNow;
        state.failDeletes = 1;

        const result = await generate({ requestedAt: REQUESTED_AT });

        expect(result.assets).toEqual([]);
        expect((await messageRows())[0]?.text).toBe("Stopped");
        expect((await fileRows()).files).toEqual([]);
        expect((await fileRows()).pendingDeletes).toHaveLength(1);
        expect(state.deletedObjects).toEqual([]);
    });

    it("keeps the files of a run that was not stopped, and deletes nothing", async () => {
        await generate({ requestedAt: REQUESTED_AT });

        const { files, pendingDeletes } = await fileRows();

        expect(files).toHaveLength(1);
        expect(files[0]?.refcount).toBe(1);
        expect(pendingDeletes).toEqual([]);
        expect(state.deletedObjects).toEqual([]);
        expect((await messageRows())[0]?.fileIds).toHaveLength(1);
    });

    it("takes back a stored clip and a stored voice file the same way when the stop landed after the store", async () => {
        const videoFetch = vi.fn(async (url: unknown) => {
            if (String(url).startsWith("https://queue.fal.run/")) {
                return Response.json({ video: { content_type: "video/mp4", url: "https://cdn.example.test/v.mp4" } });
            }

            return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "video/mp4" } });
        });

        vi.stubGlobal("fetch", videoFetch);
        process.env.FAL_API_KEY = "test-key";
        state.admin = true;
        state.onStore = stopNow;

        try {
            await generateVideo({ requestedAt: REQUESTED_AT });
        } finally {
            vi.unstubAllGlobals();
        }

        expect(state.stored).toBe(1);
        expect((await fileRows()).files).toEqual([]);
        expect(state.deletedObjects).toHaveLength(1);

        // A later request than the first stop, which it is not stopped by; its own stop lands while the voice file is stored.
        vi.setSystemTime(NOW + 60_000);
        await generateAudio({ jobId: "job-a2", requestedAt: NOW + 30_000 });

        expect(state.stored).toBe(2);
        expect((await fileRows()).files).toEqual([]);
        expect(state.deletedObjects).toHaveLength(2);
    });

    it("does not mark a run that no Stop can end (a tool's call in a text chat, no request time) and lets its result land", async () => {
        const receipt = await charge(IMAGE_LIMIT, 1);
        let rowWhileRunning: any;

        state.onProvider = async () => {
            await stopNow();
            [rowWhileRunning] = await messageRows();
        };

        const result = await generate({ charge: receipt });

        expect(rowWhileRunning.status).toBe("pending");
        expect(rowWhileRunning.providerMetadata.neoreMedia).not.toHaveProperty("stopped");
        expect(result.assets).toHaveLength(1);

        const [row] = await messageRows();

        expect(row.status).toBe("success");
        expect(row.fileIds).toHaveLength(1);
        expect(row.providerMetadata?.neoreMedia?.stopped).toBeUndefined();
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(4);
    });

    it("is not stopped by an older stop: a later request of the same prompt runs", async () => {
        await stopNow();
        vi.setSystemTime(NOW + 60_000);

        await generate({ requestedAt: NOW + 30_000 });

        expect(state.calls).toHaveLength(1);
        expect(state.stored).toBe(1);
        expect(state.refunds).toBe(0);
    });

    it("is not stopped by another person's stop of the chat", async () => {
        await stopNow("someone-else");

        await generate({ requestedAt: REQUESTED_AT });

        expect(state.calls).toHaveLength(1);
    });

    it("ends a stopped run that then failed as stopped, not as an error", async () => {
        state.onProvider = stopNow;
        state.provider = async () => {
            throw new Error("provider down");
        };

        const result = await generate({ requestedAt: REQUESTED_AT });

        expect(result.assets).toEqual([]);
        expect((await messageRows())[0]?.text).toBe("Stopped");
    });

    it("gives the units back for a stop that landed during the reference recheck, when the run then failed before the provider was called", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        state.objects.clear();
        state.onDownload = stopNow;

        await generate(withReference({ charge: receipt, requestedAt: REQUESTED_AT }));

        expect(state.calls).toHaveLength(0);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);
        expect(state.refunds).toBe(1);
        expect(await heldChats()).toBe(0);
        expect((await messageRows())[0]?.text).toBe("Stopped");
    });

    it("gives the units back for a stop that landed while the sensitive terms were read, when that read then threw", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        state.onMask = async () => {
            await stopNow();

            throw new Error("terms unavailable");
        };

        await generate({ charge: receipt, requestedAt: REQUESTED_AT });

        expect(state.calls).toHaveLength(0);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);
        expect(state.refunds).toBe(1);
    });

    it("refunds once when the save of the Stopped reply throws, and the error path settles the run again", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        state.failStopSaves = 1;
        await stopNow();

        await generate({ charge: receipt, requestedAt: REQUESTED_AT });

        expect(state.refunds).toBe(1);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);
        expect((await messageRows())[0]?.text).toBe("Stopped");
    });

    it("gives the units of a video run back when a stop landed while its plan was read and that read threw", async () => {
        const receipt = await charge(VIDEO_LIMIT, 1);

        state.onPlan = async () => {
            await stopNow();

            throw new Error("plan unavailable");
        };

        // The stop was recorded after the first check at the top of the job, so only the catch sees it.
        await generateVideo({ charge: receipt, requestedAt: REQUESTED_AT });

        expect(await unitsLeft(VIDEO_LIMIT)).toBe(5);
        expect(state.refunds).toBe(1);
        expect((await messageRows())[0]?.text).toBe("Stopped");
    });
});

describe("the allowance of a run that ends before the provider is called", () => {
    it("is given back once when the job-time recheck refuses a reference, and the reply is a failed one", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        await run(async (context) => await context.db.patch("threads", threadId as never, { lockedAt: NOW + 50 }));

        await expect(generate(withReference({ charge: receipt, requestedAt: REQUESTED_AT }))).rejects.toThrow("File not found");

        expect(state.calls).toHaveLength(0);
        expect(state.refunds).toBe(1);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);
        expect((await messageRows())[0]?.status).toBe("failed");
    });

    it("is given back once when a setup step before the reply row exists throws", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        await expect(generate({ charge: receipt, model: "no-such/image-model", requestedAt: REQUESTED_AT })).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "Model no-such/image-model is not an enabled image generation model",
        });

        expect(state.refunds).toBe(1);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);
        expect(await messageRows()).toEqual([]);
    });

    it("is given back once when the masking read of an audio run throws, and the reply is a failed one", async () => {
        const receipt = await charge(AUDIO_LIMIT, 1);

        state.onMask = async () => {
            throw new Error("terms unavailable");
        };

        await expect(generateAudio({ charge: receipt, requestedAt: REQUESTED_AT })).rejects.toThrow("Failed to generate audio");

        expect(state.speech).toHaveLength(0);
        expect(state.refunds).toBe(1);
        expect(await unitsLeft(AUDIO_LIMIT)).toBe(5);
        expect((await messageRows())[0]?.status).toBe("failed");
    });

    it("is given back once when the plan read of a video run throws, and the reply is a failed one", async () => {
        const receipt = await charge(VIDEO_LIMIT, 1);

        state.onPlan = async () => {
            throw new Error("plan unavailable");
        };

        await expect(generateVideo({ charge: receipt, requestedAt: REQUESTED_AT })).rejects.toThrow("Failed to generate video");

        expect(state.refunds).toBe(1);
        expect(await unitsLeft(VIDEO_LIMIT)).toBe(5);
        expect((await messageRows())[0]?.status).toBe("failed");
    });

    it("is kept when the provider was called, whatever then goes wrong", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        state.provider = async () => {
            throw new Error("provider down");
        };

        await expect(generate({ charge: receipt, requestedAt: REQUESTED_AT })).rejects.toThrow("provider down");

        expect(state.calls).toHaveLength(1);
        expect(state.refunds).toBe(0);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(3);
    });

    it("gives back nothing for a run that took no charge (an admin, a tier with no limit, a tool's call)", async () => {
        await run(async (context) => await context.db.patch("threads", threadId as never, { lockedAt: NOW + 50 }));

        await expect(generate(withReference({ requestedAt: REQUESTED_AT }))).rejects.toThrow("File not found");

        expect(state.refunds).toBe(0);
    });
});

describe("Stop during the preparation of an audio or video run", () => {
    it("reaches no audio provider call when it landed while the masking terms were read, and gives the unit back", async () => {
        const receipt = await charge(AUDIO_LIMIT, 1);

        state.onMask = stopNow;

        await generateAudio({ charge: receipt, requestedAt: REQUESTED_AT });

        expect(state.speech).toHaveLength(0);
        expect(state.refunds).toBe(1);
        expect(await unitsLeft(AUDIO_LIMIT)).toBe(5);
        expect((await messageRows())[0]?.text).toBe("Stopped");
    });

    it("reaches no video provider call when it landed while the plan was read, and gives the unit back", async () => {
        const receipt = await charge(VIDEO_LIMIT, 1);
        const fetchCalls: unknown[] = [];

        vi.stubGlobal("fetch", async (url: unknown) => {
            fetchCalls.push(url);

            throw new Error("the provider must not be reached");
        });
        state.onPlan = stopNow;

        try {
            await generateVideo({ charge: receipt, requestedAt: REQUESTED_AT });
        } finally {
            vi.unstubAllGlobals();
        }

        expect(fetchCalls).toEqual([]);
        expect(state.refunds).toBe(1);
        expect(await unitsLeft(VIDEO_LIMIT)).toBe(5);
        expect((await messageRows())[0]?.text).toBe("Stopped");
    });
});

/** The handler of an action as the queue runs it, against the same fake context a job gets. */
const runAction = async (action: unknown, args: Record<string, unknown>) =>
    await (action as { handler: (context: unknown, args: unknown) => Promise<unknown> }).handler(fakeContext(), args);

describe("the charge of a run that never reached the provider", () => {
    it("is given back once by the lapse handler for a job the queue dropped, whose pending row it also fails", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);
        const pending = await run(
            async (context) =>
                await context.db.insert("messages", {
                    message: { content: [{ text: "__IMAGE_GENERATING__", type: "text" }], role: "assistant" },
                    order: 1,
                    providerMetadata: { neoreJob: { jobId: "job-dead" } },
                    status: "pending",
                    stepOrder: 1,
                    text: "__IMAGE_GENERATING__",
                    threadId,
                    tool: false,
                    userId: OWNER,
                }),
        );

        // The reaper runs the handler with the args `/chat/media` stored on the claim, plus the claim's key.
        const failed = await run(
            async (context) => await context.runMutation(failAbandonedMediaJob as never, { charge: receipt, claimKey: "job-dead", threadId, userId: OWNER }),
        );

        expect(failed).toBe(true);
        expect((await run(async (context) => await context.db.get("messages", pending))).status).toBe("failed");

        // The handler hands the refund to the scheduler, which runs it: twice (a reaped lease can be handed out again) still gives back once.
        const job = harness.scheduler.list().find((entry: any) => entry.args.jobId === "job-dead");
        const args = job?.args as Record<string, unknown>;

        expect(args).toEqual({ charge: receipt, jobId: "job-dead", userId: OWNER });
        await runAction(refundLapsedMediaRun, args);
        await runAction(refundLapsedMediaRun, args);

        expect(state.refunds).toBe(1);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);
    });

    it("is given back once in total when a stop settled the run and the lapse handler comes after it", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        await stopNow();
        await generate({ charge: receipt, requestedAt: REQUESTED_AT });

        expect(state.refunds).toBe(1);

        await runAction(refundLapsedMediaRun, { charge: receipt, jobId: "job-1", userId: OWNER });

        expect(state.refunds).toBe(1);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);
    });

    it("is given back once in total when the lapse handler came first and the job then ran: the job makes no provider call", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        await runAction(refundLapsedMediaRun, { charge: receipt, jobId: "job-1", userId: OWNER });

        expect(state.refunds).toBe(1);

        await expect(generate({ charge: receipt, requestedAt: REQUESTED_AT })).rejects.toThrow("charge was given back");

        expect(state.calls).toHaveLength(0);
        expect(state.refunds).toBe(1);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);
        expect((await messageRows())[0]?.status).toBe("failed");
    });

    it("is never given back by the handler once the provider was called, whatever became of the result", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        state.provider = async () => {
            throw new Error("provider down");
        };

        await expect(generate({ charge: receipt, requestedAt: REQUESTED_AT })).rejects.toThrow("provider down");
        await runAction(refundLapsedMediaRun, { charge: receipt, jobId: "job-1", userId: OWNER });

        expect(state.refunds).toBe(0);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(3);

        // A delivery that died AFTER the provider's call, before it could store anything, is the same: the mark was written before the call.
        const second = await charge(IMAGE_LIMIT, 1);

        state.provider = async () => {
            throw new Error("the isolate was evicted");
        };
        await expect(generate({ charge: second, jobId: "job-2", requestedAt: REQUESTED_AT })).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "Failed to generate image: the isolate was evicted",
        });
        await runAction(refundLapsedMediaRun, { charge: second, jobId: "job-2", userId: OWNER });

        expect(state.refunds).toBe(0);
    });

    /** The retries the scheduler holds for a run's refund: the first by the claim's own transaction, the later ones by a retry that failed. */
    const retriesOf = (jobId: string) => [
        ...harness.scheduler.list().filter((job: any) => job.args?.jobId === jobId && job.args?.attempt !== undefined),
        ...state.scheduled
            .filter((entry) => entry[2].jobId === jobId)
            .map((entry) => {
                return { args: entry[2], delay: entry[0] };
            }),
    ];

    it("schedules the first retry in the claim's own transaction, so an action that dies after the claim leaves a retry behind", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        // The claim alone: no action runs the refund after it.
        await run(async (context) => await context.runMutation(claimMediaRefund as never, { charge: receipt, jobId: "job-1", userId: OWNER }));

        const retry = harness.scheduler.list().find((job: any) => job.args?.jobId === "job-1");

        expect(retry?.args).toEqual({ attempt: 1, charge: receipt, jobId: "job-1", userId: OWNER });
        expect(retry && retry.scheduledFor - retry.enqueuedAt).toBe(MEDIA_REFUND_RETRY_DELAYS_MS[0]);
        expect(state.refunds).toBe(0);

        // The retry finishes it; a second one, and a late handler, find it done.
        await runAction(retryMediaRefund, retry?.args as Record<string, unknown>);
        await runAction(retryMediaRefund, retry?.args as Record<string, unknown>);
        await runAction(refundLapsedMediaRun, { charge: receipt, jobId: "job-1", userId: OWNER });

        expect(state.refunds).toBe(1);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);
    });

    it("retries a refund that failed, through the scheduler, and gives the units back once", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        state.failRefunds = 1;
        await stopNow();
        await generate({ charge: receipt, requestedAt: REQUESTED_AT });

        // The first try threw: the units are still charged, and the one retry the claim scheduled is waiting a minute.
        expect(state.refunds).toBe(0);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(3);
        expect(retriesOf("job-1")).toHaveLength(1);

        const args = retriesOf("job-1")[0]?.args as Record<string, unknown>;

        expect(args).toEqual({ attempt: 1, charge: receipt, jobId: "job-1", userId: OWNER });

        await runAction(retryMediaRefund, args);

        expect(state.refunds).toBe(1);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(5);

        // A second delivery of the same retry, or a late handler, finds it done.
        await runAction(retryMediaRefund, args);
        await runAction(refundLapsedMediaRun, { charge: receipt, jobId: "job-1", userId: OWNER });

        expect(state.refunds).toBe(1);
        expect(retriesOf("job-1")).toHaveLength(1);
    });

    it("keeps retrying with a growing delay a bounded number of times, then stops and logs an error", async () => {
        const receipt = await charge(IMAGE_LIMIT, 1);

        state.failRefunds = 99;
        await stopNow();
        await generate({ charge: receipt, requestedAt: REQUESTED_AT });

        for (let attempt = 1; attempt <= MEDIA_REFUND_RETRY_DELAYS_MS.length; attempt += 1) {
            const args = retriesOf("job-1").at(-1)?.args as Record<string, unknown>;

            expect(args.attempt).toBe(attempt);
            await runAction(retryMediaRefund, args);
        }

        // The first try, then three retries: each delay used once (the first by the claim) and no retry after the last.
        expect(state.scheduled.map(([delay]) => delay)).toEqual(MEDIA_REFUND_RETRY_DELAYS_MS.slice(1));
        expect(state.refunds).toBe(0);
        expect(await unitsLeft(IMAGE_LIMIT)).toBe(4);
        expect(JSON.stringify(state.errors)).toContain("every retry");
    });

    it("keeps the receipt off every row and projection: the run's rows, the thread's UI messages, an organization reader's view, a public page and a snapshot", async () => {
        const receipt = await charge(IMAGE_LIMIT, 2);

        await generate({ charge: receipt, requestedAt: REQUESTED_AT });

        const rows = await run(async (context) => (await context.db.messages.findMany({ where: { threadId } })).page);
        const { toUIMessages } = await import("../agent/ui-messages");
        const { orgReaderMessageRow, orgReaderUiMessage } = await import("../agent/org-reader-projection");
        const { toPublicThreadMessages } = await import("./lib/public-thread");
        const { buildSnapshotMessages } = await import("./lib/snapshot");
        const uiMessages = toUIMessages(rows as never);
        const shown = JSON.stringify([
            rows,
            uiMessages,
            rows.map((row: any) => orgReaderMessageRow(row)),
            uiMessages.map((message) => orgReaderUiMessage(message)),
            toPublicThreadMessages(uiMessages as never),
            buildSnapshotMessages(uiMessages as never, false),
        ]);

        expect(shown).not.toContain("windowStart");
        expect(shown).not.toContain(IMAGE_LIMIT);
    });
});

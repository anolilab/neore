/* eslint-disable unicorn/no-await-expression-member */
/**
 * The `generateImage` job end to end, with ONLY the provider's call stubbed. The recheck is the real one: `referencesStillHeld`, the
 * chat's hold and its release, `messageReferenceKeys`, and the bytes read from a fake store. The agent is the real one `getAgent` builds
 * for a fal image model (it used to throw "is not a text model" for every such model), saving to the real rows.
 *
 * Stop (`chat/media-stop.ts`) is checked here too: a run stopped while queued makes no provider call and gives its unit back; one
 * stopped during the call drops its result and keeps the unit charged.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { NO_SERVICE_FETCH } from "../lib/services";
import { endThreadAttach } from "../agent/file-attach-thread";
import { MEDIA_STOP_SCOPE, mediaStopKey } from "./media-stop";
import { holdReferenceChatOnShard, renewReferenceChatOnShard } from "./reference-gate";

const registry = vi.hoisted(() => new Map<string, unknown>());

const state = vi.hoisted(() => {
    return {
        /** What the provider's call receives, in order. */
        calls: [] as Record<string, any>[],
        /** What the store was asked for. */
        downloads: [] as string[],
        harness: undefined as any,
        objects: new Map<string, { bytes: Uint8Array; contentType: string }>(),
        /** Runs inside the provider's call. */
        onProvider: undefined as undefined | (() => Promise<void>),
        provider: undefined as undefined | (() => Promise<unknown>),
        refunds: [] as Record<string, unknown>[],
        stored: 0,
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("ai", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("ai")>()),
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
        getAgentForUser: async (_context: unknown, _userId: string, model: string) => {
            const { default: getAgent } = await import("./lib/get-agent");

            return await getAgent(model, { gateway: NO_SERVICE_FETCH });
        },
    };
});
vi.mock("./lib/sensitive-terms-read", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./lib/sensitive-terms-read")>()), mediaMaskFor: async () => undefined };
});
vi.mock("./lib/enabled-model", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./lib/enabled-model")>()), assertPaidModel: async () => undefined };
});
vi.mock("./lib/daily-limit", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/daily-limit")>()),
        refundDailyUnits: async (_context: unknown, userId: string, charge: Record<string, unknown>) => {
            state.refunds.push({ ...charge, userId });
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

            const fileId = (await state.harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("chatFiles", { hash: "h", lastTouchedAt: 1, mediaType: "image/png", refcount: 1, storageId: "agent-files/new/1" }),
            )) as string;

            return {
                file: { fileId, storageId: "agent-files/new/1", url: "https://files.example.test/new.png" },
                filePart: { data: "storage:agent-files/new/1", mediaType: "image/png", type: "file" },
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
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "chat_media_stop", await import("./media-stop"));
    registerModule(registry, "chat_functions", await import("./functions"));
}, 60_000);

const OWNER = "image-owner";
const KEY = "agent-files/aaaa/00000000-0000-4000-8000-000000000001";
const STORED_BYTES = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
const MODEL = "fal-ai/nano-banana";
const CLIENT_URL = "https://attacker.example.test/not-ours.png";
const CHARGE = { count: 2, key: "chat/dailyImage:free", windowStart: 1000 };

let threadId: string;
let promptId: string;
let referenceMessageId: string;
let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => await harness.run(body);

const claimsOf = async (scope: string): Promise<number> =>
    await run(async (context) => (await context.db.idempotencyClaims.findMany({ where: { scope } })).page.length);

const messageRows = async (): Promise<any[]> =>
    await run(async (context) =>
        (await context.db.messages.findMany({ where: { threadId } })).page.filter(
            (row: any) => row.message?.role === "assistant" && row._id !== referenceMessageId,
        ),
    );

const fakeContext = () => {
    return {
        log: { event: vi.fn() },
        runAction: async () => {
            throw new Error("no actions here");
        },
        runMutation: async (reference: never, args: never) => await run(async (context) => await context.runMutation(reference, args)),
        runQuery: async (reference: never, args: never) => await run(async (context) => await context.runQuery(reference, args)),
        scheduler: { runAfter: vi.fn(async () => undefined) },
        storage: {
            download: async (key: string) => {
                state.downloads.push(key);

                const object = state.objects.get(key);

                return object
                    ? {
                          body: new Blob([[...object.bytes].length > 0 ? (new Uint8Array(object.bytes).buffer as ArrayBuffer) : new ArrayBuffer(0)]).stream(),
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

const withReference = (extra: Record<string, unknown> = {}) => {
    return {
        referenceCheckedAt: 10,
        referenceIds: [`msg:${referenceMessageId}:0`],
        referenceImages: ["https://files.example.test/signed-by-the-request.png"],
        ...extra,
    };
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    state.harness = harness;
    state.calls = [];
    state.downloads = [];
    state.objects = new Map([[KEY, { bytes: STORED_BYTES, contentType: "image/png" }]]);
    state.onProvider = undefined;
    state.provider = undefined;
    state.refunds = [];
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

    it("records on the pending row how many images the run asked for and who started it", async () => {
        let pendingStamp: unknown;

        state.onProvider = async () => {
            pendingStamp = (await messageRows())[0]?.providerMetadata;
        };

        await generate({ numImages: 3 });

        expect(pendingStamp).toMatchObject({ neoreJob: { jobId: "job-1" }, neoreMedia: { numImages: 3, runBy: OWNER } });
    });
});

describe("the job-time recheck of a reference", () => {
    it("hands the provider the stored object's own bytes, not the URL the request carried, and holds the chat only until the call is made", async () => {
        let heldDuringCall = 0;

        state.onProvider = async () => {
            heldDuringCall = await claimsOf("file-attach-thread");
        };

        await generate(withReference({ referenceImages: [CLIENT_URL] }));

        const base64 = btoa(String.fromCodePoint(...STORED_BYTES));
        const { image_url: imageUrl } = state.calls[0]?.providerOptions.fal as { image_url: string };

        expect(state.downloads).toEqual([KEY]);
        expect(imageUrl).toBe(`data:image/png;base64,${base64}`);
        expect(JSON.stringify(state.calls)).not.toContain(CLIENT_URL);
        expect(heldDuringCall).toBe(1);
        expect(await claimsOf("file-attach-thread")).toBe(0);
    });

    it("releases the hold when the provider fails, and the row ends failed", async () => {
        state.provider = async () => {
            throw new Error("provider down");
        };

        await expect(generate(withReference())).rejects.toThrow("provider down");

        expect(await claimsOf("file-attach-thread")).toBe(0);
        expect((await messageRows())[0]?.status).toBe("failed");
    });

    it("releases the hold when a step after it throws before the provider is called (a missing stored object)", async () => {
        state.objects.clear();

        await expect(generate(withReference())).rejects.toThrow();

        expect(state.calls).toHaveLength(0);
        expect(await claimsOf("file-attach-thread")).toBe(0);
        expect((await messageRows())[0]?.status).toBe("failed");
    });

    it("refuses a chat locked after the request: no provider call, nothing held, the row failed", async () => {
        await run(async (context) => await context.db.patch("threads", threadId as never, { lockedAt: 50 }));

        await expect(generate(withReference({ referenceCheckedAt: 10 }))).rejects.toThrow("File not found");

        expect(state.calls).toHaveLength(0);
        expect(state.downloads).toHaveLength(0);
        expect(await claimsOf("file-attach-thread")).toBe(0);
        expect((await messageRows())[0]?.status).toBe("failed");
    });

    it("refuses a caller whose grant to the chat is gone", async () => {
        await expect(generate(withReference({ userId: "grantee-without-a-grant" }))).rejects.toThrow("File not found");

        expect(state.calls).toHaveLength(0);
        expect(state.downloads).toHaveLength(0);
        expect(await claimsOf("file-attach-thread")).toBe(0);
    });

    it("refuses a reference whose message was deleted after the request", async () => {
        await run(async (context) => await context.db.delete("messages", referenceMessageId as never));

        await expect(generate(withReference())).rejects.toThrow("File not found");

        expect(state.calls).toHaveLength(0);
    });
});

describe("Stop", () => {
    const stopAt = async (at: number, userId = OWNER) => {
        await run(async (context) => {
            await context.db.insert("idempotencyClaims", {
                claimedAt: at,
                expiresAt: Date.now() + 60_000,
                key: mediaStopKey(threadId, userId),
                scope: MEDIA_STOP_SCOPE,
                userId,
            });
        });
    };

    it("makes no provider call for a run stopped while it waited, saves it as Stopped, and gives the unit back", async () => {
        await stopAt(200);

        const result = await generate({ charge: CHARGE, requestedAt: 100 });

        expect(state.calls).toHaveLength(0);
        expect(state.stored).toBe(0);
        expect(result.assets).toEqual([]);
        expect(state.refunds).toEqual([{ ...CHARGE, userId: OWNER }]);

        const [row] = await messageRows();

        expect(row.status).toBe("success");
        expect(row.text).toBe("*Stopped*");
        expect(row.providerMetadata).toMatchObject({ neoreMedia: { stopped: true } });
    });

    it("drops the result of a run stopped during the provider's call: nothing stored, nothing shown, the unit stays charged", async () => {
        state.onProvider = async () => {
            await stopAt(Date.now() + 1000);
        };

        const result = await generate({ charge: CHARGE, requestedAt: 100 });

        expect(state.calls).toHaveLength(1);
        expect(state.stored).toBe(0);
        expect(result.assets).toEqual([]);
        expect(state.refunds).toEqual([]);

        const [row] = await messageRows();

        expect(row.text).toBe("*Stopped*");
        expect(row.fileIds ?? []).toEqual([]);
    });

    it("is not stopped by an older stop: a later request of the same prompt runs", async () => {
        await stopAt(50);

        await generate({ charge: CHARGE, requestedAt: 100 });

        expect(state.calls).toHaveLength(1);
        expect(state.stored).toBe(1);
        expect(state.refunds).toEqual([]);
    });

    it("is not stopped by another person's stop of the chat", async () => {
        await stopAt(200, "someone-else");

        await generate({ charge: CHARGE, requestedAt: 100 });

        expect(state.calls).toHaveLength(1);
    });

    it("cannot be stopped when the request carried no time (a tool's or a workflow's call)", async () => {
        await stopAt(200);

        await generate({});

        expect(state.calls).toHaveLength(1);
    });

    it("ends a stopped run that then failed as stopped, not as an error", async () => {
        state.onProvider = async () => {
            await stopAt(Date.now() + 1000);
        };
        state.provider = async () => {
            throw new Error("provider down");
        };

        const result = await generate({ requestedAt: 100 });

        expect(result.assets).toEqual([]);
        expect((await messageRows())[0]?.text).toBe("*Stopped*");
    });
});

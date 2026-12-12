/**
 * The backend-started `acp_cancel` call has its own open-call budget; a call that can no longer be claimed
 * (past `ACP_CLAIM_WINDOW_MS`) must not count against it, or Stop stays refused after an offline spell.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `lib/encryption.ts` refuses to load without a key.
const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { default: schema } = await import("../../schema");
const { encryptKey } = await import("../../lib/encryption");
const { createAcpCall, createAcpCancelCall } = await import("./acp-call");
const {
    ACP_CLAIM_WINDOW_MS,
    MAX_ACP_SEND_INPUT_BYTES,
    MAX_DEVICE_INPUT_BYTES,
    MAX_OPEN_ACP_CALLS_PER_DEVICE,
    MAX_OPEN_ACP_CLONES_PER_DEVICE,
    MAX_OPEN_ACP_SET_CONFIGS_PER_DEVICE,
    MIN_CONTEXT_PROTOCOL,
} = await import("./constants");
const { HOST_CONTEXT_MAX_BYTES } = await import("../../acp/lib/constants");
const { utf8Length } = await import("./signing");

const OWNER = "owner";
const NOW = 1_000_000_000;

let harness: ReturnType<typeof lunoraTest>;
let deviceId: string;
let threadId: string;

const insertCall = async (fields: Record<string, unknown>) =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("deviceCalls", {
                createdAt: NOW,
                deadline: NOW + 600_000,
                deviceId,
                deviceName: "Laptop",
                envelope: "",
                input: "{}",
                signature: "",
                status: "pending",
                taintedBy: [],
                threadId,
                toolName: "acp_cancel",
                userId: OWNER,
                ...fields,
            }),
    );

const cancel = async () =>
    await harness.run(
        async (ctx: any) =>
            await createAcpCancelCall(ctx, { deviceId: deviceId as never, hostSessionId: "s", threadId: threadId as never, turnId: "t", userId: OWNER }, NOW),
    );

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    deviceId = (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("devices", {
                createdAt: NOW,
                encryptedSecret: await encryptKey("00".repeat(32), "device-secrets"),
                name: "Laptop",
                platform: "linux",
                userId: OWNER,
            }),
    )) as string;
    threadId = (await harness.run(
        async (ctx: any) => await ctx.db.insert("threads", { runner: "host", status: "active", title: "Agent", userId: OWNER }),
    )) as string;
});

afterEach(() => {
    harness.close();
});

describe("createAcpCall for an option change", () => {
    // A change needs the computer to be online (only a Stop may wait for it), so the device has been seen just now.
    const seen = async () => await harness.run(async (ctx: any) => await ctx.db.patch("devices", deviceId, { lastSeenAt: NOW }));
    const change = async () =>
        await harness.run(
            async (ctx: any) =>
                await createAcpCall(
                    ctx,
                    {
                        deviceId: deviceId as never,
                        input: { optionId: "model", valueId: "deep" },
                        kind: "acp_set_config",
                        threadId: threadId as never,
                        userId: OWNER,
                    },
                    NOW,
                ),
        );

    it("is not refused while the send budget is spent: an option change has a budget of its own", async () => {
        await seen();

        for (let index = 0; index < MAX_OPEN_ACP_CALLS_PER_DEVICE; index += 1) {
            await insertCall({ toolName: "acp_send" });
        }

        expect(await change()).toHaveProperty("callId");
    });

    it("is refused as busy once its own budget is spent", async () => {
        await seen();

        for (let index = 0; index < MAX_OPEN_ACP_SET_CONFIGS_PER_DEVICE; index += 1) {
            await insertCall({ toolName: "acp_set_config" });
        }

        expect(await change()).toEqual({ error: "busy" });
    });
});

describe("createAcpCall for a clone", () => {
    const seen = async () => await harness.run(async (ctx: any) => await ctx.db.patch("devices", deviceId, { lastSeenAt: NOW }));
    const clone = async () =>
        await harness.run(
            async (ctx: any) =>
                await createAcpCall(
                    ctx,
                    {
                        deviceId: deviceId as never,
                        input: { folderId: "f1", repo: "https://github.com/anolilab/neore.git" },
                        kind: "acp_clone",
                        threadId: threadId as never,
                        userId: OWNER,
                    },
                    NOW,
                ),
        );
    const send = async () =>
        await harness.run(
            async (ctx: any) =>
                await createAcpCall(
                    ctx,
                    {
                        deviceId: deviceId as never,
                        input: { sessionId: "s", text: "hi", turnId: "t" },
                        kind: "acp_send",
                        threadId: threadId as never,
                        userId: OWNER,
                    },
                    NOW,
                ),
        );

    it("is not refused while the send budget is spent: a clone has a budget of its own", async () => {
        await seen();

        for (let index = 0; index < MAX_OPEN_ACP_CALLS_PER_DEVICE; index += 1) {
            await insertCall({ toolName: "acp_send" });
        }

        expect(await clone()).toHaveProperty("callId");
    });

    it("does not hold back a send while a clone is open", async () => {
        await seen();

        for (let index = 0; index < MAX_OPEN_ACP_CLONES_PER_DEVICE; index += 1) {
            await insertCall({ status: "claimed", toolName: "acp_clone" });
        }

        expect(await send()).toHaveProperty("callId");
    });

    it("stops counting past its claim window for a send, and keeps counting for a clone", async () => {
        await seen();

        for (let index = 0; index < MAX_OPEN_ACP_CALLS_PER_DEVICE; index += 1) {
            await insertCall({ claimedAt: NOW - 90_000, createdAt: NOW - ACP_CLAIM_WINDOW_MS - 1, toolName: "acp_send" });
        }

        expect(await send()).toHaveProperty("callId");

        await insertCall({ claimedAt: NOW - 90_000, createdAt: NOW - ACP_CLAIM_WINDOW_MS - 1, toolName: "acp_clone" });

        expect(await clone()).toEqual({ error: "busy" });
    });

    it("is refused as busy once its own budget is spent, however old the claimed clone", async () => {
        await seen();

        for (let index = 0; index < MAX_OPEN_ACP_CLONES_PER_DEVICE; index += 1) {
            await insertCall({ claimedAt: NOW - 1000, createdAt: NOW - ACP_CLAIM_WINDOW_MS - 1, status: "claimed", toolName: "acp_clone" });
        }

        expect(await clone()).toEqual({ error: "busy" });
    });
});

describe("createAcpCancelCall", () => {
    it("is refused as busy while the budget is spent on claimable calls", async () => {
        for (let index = 0; index < MAX_OPEN_ACP_CALLS_PER_DEVICE; index += 1) {
            await insertCall({});
        }

        await expect(cancel()).resolves.toEqual({ error: "busy" });
    });

    it("does not count pending calls past their claim window", async () => {
        for (let index = 0; index < MAX_OPEN_ACP_CALLS_PER_DEVICE; index += 1) {
            await insertCall({ createdAt: NOW - ACP_CLAIM_WINDOW_MS - 1 });
        }

        await expect(cancel()).resolves.toHaveProperty("callId");
    });

    it("still counts a claimed call, however old", async () => {
        for (let index = 0; index < MAX_OPEN_ACP_CALLS_PER_DEVICE; index += 1) {
            await insertCall({ claimedAt: NOW - 1000, createdAt: NOW - ACP_CLAIM_WINDOW_MS - 1, status: "claimed" });
        }

        await expect(cancel()).resolves.toEqual({ error: "busy" });
    });
});

describe("createAcpCall taint", () => {
    const send = async (taintedBy?: string[]) =>
        await harness.run(
            async (ctx: any) =>
                await createAcpCall(
                    ctx,
                    {
                        deviceId: deviceId as never,
                        input: { sessionId: "s", text: "hi", turnId: "t" },
                        kind: "acp_send",
                        taintedBy: taintedBy as never,
                        threadId: threadId as never,
                        userId: OWNER,
                    },
                    Date.now(),
                ),
        );

    const lastCall = async (): Promise<{ envelope: string; taintedBy: string[] }> => {
        const { page } = (await harness.run(async (ctx: any) => await ctx.db.deviceCalls.findMany({ where: {} }))) as { page: any[] };

        return page.at(-1);
    };

    it("signs the taint it is given into the row and the envelope, in the stable order", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("devices", deviceId, { lastSeenAt: Date.now() }));
        expect(await send(["mcp", "web"])).toHaveProperty("callId");

        const call = await lastCall();

        expect(call.taintedBy).toEqual(["web", "mcp"]);
        expect(JSON.parse(call.envelope)).toMatchObject({ taintedBy: ["web", "mcp"] });
    });

    it("is untainted when nothing says otherwise", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("devices", deviceId, { lastSeenAt: Date.now() }));
        await send();

        const call = await lastCall();

        expect(call.taintedBy).toEqual([]);
    });
});

describe("createAcpCall input cap", () => {
    // The JSON of `{ sessionId, text, turnId }` around the text: counted in so each case lands exactly on a cap.
    const sized = (input: Record<string, string>, bytes: number, key: "context" | "text"): Record<string, string> => {
        const base = utf8Length(JSON.stringify({ ...input, [key]: "" }));

        return { ...input, [key]: "x".repeat(bytes - base) };
    };
    const reporting = async (fields: Record<string, unknown>) =>
        await harness.run(async (ctx: any) => await ctx.db.patch("devices", deviceId, { lastSeenAt: NOW, ...fields }));
    const call = async (kind: "acp_cancel" | "acp_send" | "acp_start", input: Record<string, string>) =>
        await harness.run(
            async (ctx: any) => await createAcpCall(ctx, { deviceId: deviceId as never, input, kind, threadId: threadId as never, userId: OWNER }, NOW),
        );
    const prompt = { sessionId: "s", text: "hi", turnId: "t" };
    const full = { ...prompt, context: "c".repeat(HOST_CONTEXT_MAX_BYTES) };

    describe("for a computer that takes a context", () => {
        beforeEach(async () => {
            await reporting({ contextPush: true, hostProtocol: MIN_CONTEXT_PROTOCOL });
        });

        it("takes a send without a context up to the base cap and refuses it above", async () => {
            expect(await call("acp_send", sized(prompt, MAX_DEVICE_INPUT_BYTES, "text"))).toHaveProperty("callId");
            expect(await call("acp_send", sized(prompt, MAX_DEVICE_INPUT_BYTES + 1, "text"))).toEqual({ error: "input_too_large" });
        });

        it("refuses a long prompt the base cap refuses even when no context rides with it", async () => {
            expect(await call("acp_send", sized(prompt, MAX_ACP_SEND_INPUT_BYTES, "text"))).toEqual({ error: "input_too_large" });
        });

        it("signs a short prompt with a full-size context", async () => {
            expect(await call("acp_send", full)).toHaveProperty("callId");
        });

        it("takes a send with a context up to the extended cap and refuses it above", async () => {
            const withContext = { ...prompt, context: "" };

            expect(await call("acp_send", sized(withContext, MAX_ACP_SEND_INPUT_BYTES, "context"))).toHaveProperty("callId");
            expect(await call("acp_send", sized(withContext, MAX_ACP_SEND_INPUT_BYTES + 1, "context"))).toEqual({ error: "input_too_large" });
        });

        it("gives the extra room to an acp_send alone: any other kind that names a context stays at the base cap", async () => {
            expect(await call("acp_start", { context: "c".repeat(MAX_DEVICE_INPUT_BYTES) })).toEqual({ error: "input_too_large" });
            expect(await call("acp_cancel", { context: "c".repeat(MAX_DEVICE_INPUT_BYTES), sessionId: "s", turnId: "t" })).toEqual({
                error: "input_too_large",
            });
        });
    });

    describe("for a computer that does not", () => {
        it.each([
            ["reported protocol 3", { contextPush: true, hostProtocol: MIN_CONTEXT_PROTOCOL - 1 }],
            ["reported no protocol", { contextPush: true }],
            ["has the switch off", { contextPush: false, hostProtocol: MIN_CONTEXT_PROTOCOL }],
            ["never reported the switch", { hostProtocol: MIN_CONTEXT_PROTOCOL }],
        ])("keeps the base cap for a send with a context when it %s", async (_name, fields) => {
            await reporting(fields);

            expect(await call("acp_send", full)).toEqual({ error: "input_too_large" });
            expect(await call("acp_send", { ...prompt, context: "c" })).toHaveProperty("callId");
        });
    });
});

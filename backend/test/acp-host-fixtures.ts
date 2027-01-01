/* eslint-disable unicorn/no-await-expression-member -- reads a function off a module, or a field off a row, just awaited */
/**
 * Fixtures for suites that need a paired computer with an open coding-agent session and a turn waiting on a permission request
 * (`acp/remote.test.ts`, `notifications/phone-host-permission.test.ts`). The suite owns the harness and the owner, so it passes
 * them in as getters; the modules under test are imported on first use, after the suite's own `vi.mock` and `vi.stubEnv` calls.
 */
import type { lunoraTest } from "@lunora/testing";

import { MIN_WORKTREE_PROTOCOL } from "../lunora/devices/lib/constants";
import { signedIn } from "./signed-in";

export type Harness = ReturnType<typeof lunoraTest>;
export type Row = Record<string, any>;

export interface Device {
    deviceId: string;
    secret: string;
}

export const OFFER = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" };
export const SESSION_OPEN = { ...OFFER, kind: "session_open" };

export const hostFixtures = (suite: { harness: () => Harness; ownerId: () => string }) => {
    let manifestAt = 0;

    const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await suite.harness().run(read)) as T;

    const as = (userId: string) => suite.harness().withIdentity({ userId } as never);

    const insertUser = async () =>
        (await run(
            async (ctx: any) =>
                await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
        )) as string;

    const manifest = async (deviceId: string, secret: string, extra: Record<string, unknown>) => {
        const { signDevicePayload } = await import("../lunora/devices/lib/signing");

        manifestAt += 1;

        const payload = JSON.stringify({ deviceId, issuedAt: Date.now() + manifestAt, kind: "manifest", tools: [], v: 1, ...extra });

        return { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) };
    };

    const rows = async (table: string, where: Row = {}): Promise<Row[]> =>
        await run(async (ctx) => {
            const { page } = await ctx.db[table].findMany({ where });

            return page as Row[];
        });

    /** A paired, online device that offers the (agent, folder) pair. */
    const pairedDevice = async (userId: string, offers: unknown[] = [OFFER], extra: Row = {}): Promise<Device> => {
        const devices = await import("../lunora/devices/functions");
        const { deviceId, secret } = (await signedIn(suite.harness(), userId).mutation(
            devices.registerDevice as never,
            { name: "Laptop", platform: "linux" } as never,
        )) as Device;

        await as(userId).mutation(devices.updateDeviceManifest as never, (await manifest(deviceId, secret, { acpOffers: offers, ...extra })) as never);

        return { deviceId, secret };
    };

    /** A local-style session on the device: the desktop's `session_open`, as the ingest applies it. */
    const openSession = async (device: Device, hostSessionId = "host-s1"): Promise<string> => {
        const { applyHostEvents } = await import("../lunora/acp/ingest");
        const result = await run(
            async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [SESSION_OPEN], sessionId: hostSessionId }),
        );

        return result.threadId as string;
    };

    const sendText = async (threadId: string, text = "fix the bug", requestId = crypto.randomUUID(), userId = suite.ownerId(), unlockProof?: string) => {
        const send = await import("../lunora/acp/send");

        return await run(async (ctx) => await ctx.runMutation(send.sendToHost, { plan: "free", requestId, text, threadId, unlockProof, userId }));
    };

    const streamOf = async (threadId: string): Promise<Row> => {
        const [stream] = await rows("persistentStreams", { threadId });

        return stream as Row;
    };

    /** One permission request on a stream, with the options of `kinds`, and the stream waiting on it. */
    const addRequest = async (
        streamId: string,
        seq: number,
        requestId: string,
        kinds: string[] = ["allow_once", "allow_always", "reject_once"],
        complete?: boolean,
    ) =>
        await run(async (ctx) => {
            await ctx.db.persistentChunks.insert({
                event: {
                    kind: "permission_request",
                    options: kinds.map((kind) => {
                        return { kind, name: kind, optionId: `${requestId}-${kind}` };
                    }),
                    requestId,
                    tool: "Run tests",
                    ...(complete !== undefined && { complete }),
                },
                seq,
                streamId,
                text: "",
            });
            await ctx.db.patch("persistentStreams", streamId, { hostPendingPermissions: [requestId] });
        });

    return { addRequest, as, insertUser, manifest, openSession, pairedDevice, rows, run, sendText, streamOf };
};

export const CLAUDE = OFFER;
export const CODEX = { agentKey: "codex", agentLabel: "Codex", folderId: "f1", folderLabel: "neore" };

/** On top of {@link hostFixtures}: a chat with history on such a computer, and what its sessions, starts and sends come to (`session-reopen.test.ts`, `session-resume.test.ts`). */
export const hostChatFixtures = (suite: { ownerId: () => string }, fixtures: ReturnType<typeof hostFixtures>) => {
    /** A paired, online computer that offers both agents and reports the worktree protocol, or a later one. */
    const pairedDevice = async (protocol: number = MIN_WORKTREE_PROTOCOL): Promise<Device> =>
        await fixtures.pairedDevice(suite.ownerId(), [CLAUDE, CODEX], { protocol });

    const addTurn = async (threadId: string, order: number, role: "assistant" | "user", text: string, parentMessageId?: string) =>
        await fixtures.run(
            async (ctx) =>
                await ctx.db.insert("messages", {
                    message: role === "user" ? { content: text, role } : { content: [{ text, type: "text" as const }], role },
                    order,
                    ...(parentMessageId !== undefined && { parentMessageId }),
                    status: "success",
                    stepOrder: role === "user" ? 0 : 1,
                    text,
                    threadId,
                    tool: false,
                    userId: suite.ownerId(),
                }),
        );

    /** A host thread whose agent is open and idle, with two turns of history. */
    const hostThread = async (device: Device): Promise<string> => {
        const result = await fixtures.run(
            async (ctx) =>
                await ctx.runMutation((await import("../lunora/acp/ingest")).applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [{ ...CLAUDE, kind: "session_open" }],
                    sessionId: "host-s1",
                }),
        );
        const threadId = result.threadId as string;

        // Linked as a chat's rows are, with the thread's leaf on the last, so a divider follows it and the path reaches the first prompt.
        let parent: string | undefined;

        for (let order = 0; order < 2; order += 1) {
            parent = (await addTurn(threadId, order, "user", `question ${String(order)}`, parent)) as string;
            parent = (await addTurn(threadId, order, "assistant", `answer ${String(order)}`, parent)) as string;
        }

        await fixtures.run(async (ctx) => await ctx.db.patch("threads", threadId as never, { activeLeafMessageId: parent as never }));

        return threadId;
    };

    const sessionsOf = async (threadId: string): Promise<Row[]> =>
        (await fixtures.rows("acpSessions", { threadId })).toSorted((a, b) => a._creationTime - b._creationTime);

    const newest = async (threadId: string): Promise<Row> => (await sessionsOf(threadId)).at(-1) as Row;

    const startCalls = async (): Promise<Row[]> =>
        (await fixtures.rows("deviceCalls", { toolName: "acp_start" })).toSorted((a, b) => a._creationTime - b._creationTime);

    const acpSends = async (): Promise<Row[]> =>
        (await fixtures.rows("deviceCalls", { toolName: "acp_send" })).toSorted((a, b) => a._creationTime - b._creationTime);

    const sendOutcome = async (threadId: string, text = "carry on", requestId = crypto.randomUUID(), extra: Row = {}) =>
        (
            await fixtures.run(
                async (ctx) =>
                    await ctx.runMutation((await import("../lunora/acp/send")).sendToHost, {
                        plan: "free",
                        requestId,
                        text,
                        threadId,
                        userId: suite.ownerId(),
                        ...extra,
                    }),
            )
        ).outcome as string;

    const readSession = async (threadId: string) =>
        (await fixtures.as(suite.ownerId()).query((await import("../lunora/acp/functions")).getHostSession as never, { threadId } as never)) as Row | null;

    const post = async (device: Device, hostSessionId: string, events: Row[], extra: Row = {}) =>
        await fixtures.run(
            async (ctx) =>
                await ctx.runMutation((await import("../lunora/acp/ingest")).applyHostEvents, {
                    deviceId: device.deviceId,
                    events,
                    sessionId: hostSessionId,
                    ...extra,
                }),
        );

    return { acpSends, addTurn, hostThread, newest, pairedDevice, post, readSession, sendOutcome, sessionsOf, startCalls };
};

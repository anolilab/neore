/**
 * Fixtures for suites that need a paired computer with an open coding-agent session and a turn waiting on a permission request
 * (`acp/remote.test.ts`, `notifications/phone-host-permission.test.ts`). The suite owns the harness and the owner, so it passes
 * them in as getters; the modules under test are imported on first use, after the suite's own `vi.mock` and `vi.stubEnv` calls.
 */
import type { lunoraTest } from "@lunora/testing";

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
    const pairedDevice = async (userId: string, offers: unknown[] = [OFFER]): Promise<Device> => {
        const devices = await import("../lunora/devices/functions");
        const { deviceId, secret } = (await as(userId).mutation(devices.registerDevice as never, { name: "Laptop", platform: "linux" } as never)) as Device;

        await as(userId).mutation(devices.updateDeviceManifest as never, (await manifest(deviceId, secret, { acpOffers: offers })) as never);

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

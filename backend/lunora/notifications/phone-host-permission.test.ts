/**
 * The phone's alert for a host-run thread's permission pause (`phone-content.ts#hostPermissionPushNames`, `phone-delivery.ts#phoneMessage`)
 * against the in-memory harness: what it offers, and that it carries nothing the agent wrote. The cloud approval's counterpart is
 * `phone-approval.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hostFixtures } from "../../test/acp-host-fixtures";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { registerModule } = await import("../../test/registered-api");
const { default: schema } = await import("../schema");
const { applyHostEvents, raiseHostPermissionAlert, recordOpenedRunner } = await import("../acp/ingest");
const { parseHostPermissionKey } = await import("../acp/lib/host-permission-key");
const { hostPermissionPushNames } = await import("./phone-content");
const { phoneMessage } = await import("./phone-delivery");
const { archiveThread } = await import("../agent/threads");

registerModule(registry, "acp_calls", await import("../acp/calls"));
registerModule(registry, "acp_ingest", await import("../acp/ingest"));
registerModule(registry, "acp_remote", await import("../acp/remote"));
registerModule(registry, "agent_messages", await import("../agent/messages"));
registerModule(registry, "agent_threads", await import("../agent/threads"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
// Left as a path reference, so the harness scheduler dispatches the job an open schedules by its path.
registry.delete("acp_ingest:recordOpenedRunner");

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const { addRequest, insertUser, openSession, pairedDevice, rows, run, sendText, streamOf } = hostFixtures({ harness: () => harness, ownerId: () => ownerId });

beforeEach(async () => {
    harness = lunoraTest(schema as never, { functions: { "acp_ingest:recordOpenedRunner": recordOpenedRunner } } as never);
    ownerId = await insertUser();
});

afterEach(() => {
    harness.close();
});

const PAUSE_SECRET_TEXT = /rm -rf|the-secret-folder|customer-ledger|private-notes|the-secret-option|ShellRunner/u;

describe("the phone alert for a host-run thread's pause", () => {
    const waiting = async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);

        await sendText(threadId);

        const stream = await streamOf(threadId);

        await addRequest(stream._id, 0, "r1");

        return { stream, threadId };
    };

    const names = async (streamId: string, threadId: string, userId = ownerId) =>
        await run(async (ctx) => await hostPermissionPushNames(ctx, { streamId, threadId, userId }));

    it("offers Approve for a request with an allow-once option, naming the request and the teammate and nothing else", async () => {
        const { stream, threadId } = await waiting();

        expect(await names(stream._id, threadId)).toStrictEqual({ canApprove: true, requestId: "r1", teammate: "Neore" });
    });

    it("names the thread's own teammate when it has one", async () => {
        const { stream, threadId } = await waiting();
        const botId = await run(
            async (ctx) =>
                await ctx.db.insert("bots", { computerEnabled: false, createdAt: 1, instructions: "", model: "m", name: "Ada", updatedAt: 1, userId: ownerId }),
        );

        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { botId }));

        expect(await names(stream._id, threadId)).toMatchObject({ teammate: "Ada" });
    });

    it("names the first request still waiting, and the next one once it is answered", async () => {
        const { stream, threadId } = await waiting();

        await addRequest(stream._id, 1, "r2");
        await run(async (ctx) => await ctx.db.patch("persistentStreams", stream._id, { hostPendingPermissions: ["r1", "r2"] }));

        expect(await names(stream._id, threadId)).toMatchObject({ requestId: "r1" });

        await run(async (ctx) => await ctx.db.patch("persistentStreams", stream._id, { hostPendingPermissions: ["r2"] }));

        expect(await names(stream._id, threadId)).toMatchObject({ requestId: "r2" });
    });

    it("offers Deny alone when the agent offered no allow-once option", async () => {
        const { stream, threadId } = await waiting();

        await addRequest(stream._id, 1, "r2", ["reject_once"]);

        expect(await names(stream._id, threadId)).toMatchObject({ canApprove: false, requestId: "r2" });
    });

    it("offers Deny alone for a request that was cut", async () => {
        const { stream, threadId } = await waiting();

        await addRequest(stream._id, 1, "r2", ["allow_once", "reject_once"], false);

        expect(await names(stream._id, threadId)).toMatchObject({ canApprove: false, requestId: "r2" });
    });

    it.each(["tainted", "restored"] as const)("offers Deny alone while the computer allows this session only in its own window (%s)", async (reason) => {
        const { stream, threadId } = await waiting();

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({ where: { threadId } });

            await ctx.db.patch("acpSessions", page[0]._id, reason === "tainted" ? { taintedBy: ["web"] } : { restored: true });
        });

        expect(await names(stream._id, threadId)).toMatchObject({ canApprove: false, requestId: "r1" });
    });

    it("offers Deny alone for a chat resumed after a restart: the alert cannot say that Neore does not know everything it read", async () => {
        const { stream, threadId } = await waiting();

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({ where: { threadId } });

            await ctx.db.patch("acpSessions", page[0]._id, { resumed: true });
        });

        expect(await names(stream._id, threadId)).toMatchObject({ canApprove: false, requestId: "r1" });
    });

    // The alert's own write brings the chat back: the push it schedules drops an archived chat.
    it("still alerts for a chat archived while its turn ran", async () => {
        const { stream, threadId } = await waiting();

        await run(async (ctx) => await ctx.runMutation(archiveThread, { threadId }));

        expect(await names(stream._id, threadId)).toBeNull();

        await run(async (ctx) => await ctx.runMutation(raiseHostPermissionAlert, { pauseSeq: 0, requestId: "r1", streamId: stream._id }));

        await expect(run(async (ctx) => await ctx.db.get("threads", threadId as never))).resolves.toMatchObject({ status: "running" });
        expect(await names(stream._id, threadId)).toMatchObject({ requestId: "r1" });
    });

    it("leaves a chat archived again alone when the alert runs twice", async () => {
        const { stream, threadId } = await waiting();
        const alert = async () =>
            await run(async (ctx) => await ctx.runMutation(raiseHostPermissionAlert, { pauseSeq: 0, requestId: "r1", streamId: stream._id }));

        await run(async (ctx) => await ctx.runMutation(archiveThread, { threadId }));
        await alert();
        await expect(run(async (ctx) => await ctx.db.get("threads", threadId as never))).resolves.toMatchObject({ status: "running" });
        await run(async (ctx) => await ctx.runMutation(archiveThread, { threadId }));
        await alert();

        await expect(run(async (ctx) => await ctx.db.get("threads", threadId as never))).resolves.toMatchObject({ status: "archived" });
    });

    it("answers nothing once the request is answered", async () => {
        const { stream, threadId } = await waiting();

        await run(async (ctx) => await ctx.db.patch("persistentStreams", stream._id, { hostPendingPermissions: [] }));

        expect(await names(stream._id, threadId)).toBeNull();
    });

    it("answers nothing once the turn ended, or for a stream that is not the thread's live one", async () => {
        const { stream, threadId } = await waiting();

        expect(await names("some-other-stream", threadId)).toBeNull();

        await run(async (ctx) => await ctx.db.patch("persistentStreams", stream._id, { status: "done" }));

        expect(await names(stream._id, threadId)).toBeNull();
    });

    it("answers nothing once the session ended", async () => {
        const { stream, threadId } = await waiting();

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({ where: { threadId } });

            await ctx.db.patch("acpSessions", page[0]._id, { status: "ended" });
        });

        expect(await names(stream._id, threadId)).toBeNull();
    });

    it("falls back to the generic alert when the turn still waits but its request is beyond what the scan reads", async () => {
        const { stream, threadId } = await waiting();

        // More newer chunks than `REQUEST_SCAN_CHUNKS` (400): the agent is blocked, but a long burst of output came after its request.
        await run(async (ctx) => {
            for (let seq = 1; seq <= 401; seq += 1) {
                await ctx.db.persistentChunks.insert({ seq, streamId: stream._id, text: "x" });
            }
        });

        expect(await names(stream._id, threadId)).toStrictEqual({ generic: true });
    });

    it("falls back to the generic alert when the live stream's thread has no session row", async () => {
        const { stream, threadId } = await waiting();

        await run(async (ctx) => {
            const { page } = await ctx.db.acpSessions.findMany({ where: { threadId } });

            await ctx.db.delete("acpSessions", page[0]._id);
        });

        expect(await names(stream._id, threadId)).toStrictEqual({ generic: true });
    });

    it("answers nothing for a thread that is not the caller's, and the generic alert for the caller's locked one", async () => {
        const { stream, threadId } = await waiting();
        const stranger = await insertUser();

        expect(await names(stream._id, threadId, stranger)).toBeNull();

        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { lockedAt: Date.now() }));

        expect(await names(stream._id, threadId)).toStrictEqual({ locked: true });
        expect(await names(stream._id, threadId, stranger)).toBeNull();
    });

    it("answers nothing for an archived or deleted thread, or one that is not a host thread", async () => {
        const { stream, threadId } = await waiting();

        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { status: "archived" }));
        expect(await names(stream._id, threadId)).toBeNull();

        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { deleted: true, status: "active" }));
        expect(await names(stream._id, threadId)).toBeNull();

        // A cloud thread (no runner) with the same stream id on it reads as nothing: the check is the thread's own runner, not the stream's.
        await run(async (ctx) => await ctx.db.patch("threads", threadId as never, { deleted: false, runner: null as never }));
        expect(await names(stream._id, threadId)).toBeNull();
    });

    it("builds an alert that carries nothing the agent wrote about the request", async () => {
        const { stream, threadId } = await waiting();

        await run(async (ctx) => {
            await ctx.db.persistentChunks.insert({
                event: {
                    command: "rm -rf the-secret-folder",
                    folder: "/home/me/customer-ledger",
                    kind: "permission_request",
                    options: [
                        { kind: "allow_once", name: "Allow the-secret-option", optionId: "secret-allow" },
                        { kind: "reject_once", name: "Reject the-secret-option", optionId: "secret-reject" },
                    ],
                    requestId: "r9",
                    target: "/home/me/private-notes.txt",
                    tool: "ShellRunner",
                },
                seq: 5,
                streamId: stream._id,
                text: "",
            });
            await ctx.db.patch("persistentStreams", stream._id, { hostPendingPermissions: ["r9"] });
        });

        const found = await names(stream._id, threadId);

        // It runs a command, which the alert cannot show: Deny alone.
        expect(found).toMatchObject({ canApprove: false, requestId: "r9" });

        const message = phoneMessage(
            { language: "en", platform: "ios", token: "ExponentPushToken[abc]" },
            { actionable: { ...(found as never as object), kind: "host" } as never, notificationId: "n1", threadId, urgency: "high" },
        );

        expect(JSON.stringify(found)).not.toMatch(PAUSE_SECRET_TEXT);
        expect(JSON.stringify(message)).not.toMatch(PAUSE_SECRET_TEXT);
        expect(message.title).toBe("A tool");
        expect(message.categoryId).toBe("host_permission_deny_only");
        expect(message.data).toStrictEqual({ hostRequestId: "r9", notificationId: "n1", threadId });
    });

    it("offers Deny alone for a request that runs a command, and Approve for one that names only a target", async () => {
        const { stream, threadId } = await waiting();
        const request = async (seq: number, requestId: string, extra: Record<string, unknown>) =>
            await run(async (ctx) => {
                await ctx.db.persistentChunks.insert({
                    event: {
                        kind: "permission_request",
                        options: [
                            { kind: "allow_once", name: "Allow", optionId: `${requestId}-allow_once` },
                            { kind: "reject_once", name: "Reject", optionId: `${requestId}-reject_once` },
                        ],
                        requestId,
                        tool: "Run",
                        ...extra,
                    },
                    seq,
                    streamId: stream._id,
                    text: "",
                });
                await ctx.db.patch("persistentStreams", stream._id, { hostPendingPermissions: [requestId] });
            });

        await request(3, "cmd", { command: "npm test" });
        expect(await names(stream._id, threadId)).toStrictEqual({ canApprove: false, requestId: "cmd", teammate: "Neore" });

        await request(4, "file", { target: "/work/notes.txt" });
        expect(await names(stream._id, threadId)).toStrictEqual({ canApprove: true, requestId: "file", teammate: "Neore" });

        // An allow that lets later steps through as well, in words the alert does not show.
        await request(7, "wide", { options: [{ kind: "allow_once", name: "Yes, and approve later steps automatically", optionId: "yes" }], toolKind: "other" });
        expect(await names(stream._id, threadId)).toStrictEqual({ canApprove: false, requestId: "wide", teammate: "Neore" });

        // The computer found no command under the keys it reads, but the agent called the tool an execute one.
        await request(5, "exec", { toolKind: "execute" });
        expect(await names(stream._id, threadId)).toStrictEqual({ canApprove: false, requestId: "exec", teammate: "Neore" });

        await request(6, "edit", { toolKind: "edit" });
        expect(await names(stream._id, threadId)).toStrictEqual({ canApprove: true, requestId: "edit", teammate: "Neore" });

        // A hidden character the alert cannot spell out: in the target, the tool, or the name of an option.
        await request(8, "hidden-target", { target: "/work/a\u{202E}txt.md" });
        expect(await names(stream._id, threadId)).toStrictEqual({ canApprove: false, requestId: "hidden-target", teammate: "Neore" });

        await request(9, "hidden-tool", { target: "/work/notes.txt", tool: "Write\u{202E}" });
        expect(await names(stream._id, threadId)).toStrictEqual({ canApprove: false, requestId: "hidden-tool", teammate: "Neore" });

        await request(10, "hidden-option", { options: [{ kind: "allow_once", name: "Allow\u{202E}", optionId: "yes" }], target: "/work/notes.txt" });
        expect(await names(stream._id, threadId)).toStrictEqual({ canApprove: false, requestId: "hidden-option", teammate: "Neore" });
    });

    it("carries the tool kind a computer posts into the alert's decision, and reads a post that has none as before", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);
        const post = async (firstSeq: number, events: unknown[]) =>
            await run(
                async (ctx) =>
                    await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events, firstSeq, sessionId: "host-s1", threadId, turnId: "t1" }),
            );
        const allow = [{ kind: "allow_once", name: "Allow", optionId: "o1" }];

        await post(0, [
            { kind: "turn_start", text: "go" },
            { kind: "permission_request", options: allow, requestId: "r1", tool: "Bash", toolKind: "execute" },
        ]);

        const stream = await streamOf(threadId);

        expect(await names(stream._id, threadId)).toStrictEqual({ canApprove: false, requestId: "r1", teammate: "Neore" });

        // An older computer sends no kind and no command: the alert offers Approve, as it did.
        await post(2, [
            { kind: "permission_resolved", outcome: "allowed", requestId: "r1" },
            { kind: "permission_request", options: allow, requestId: "r2", tool: "Bash" },
        ]);

        expect(await names(stream._id, threadId)).toStrictEqual({ canApprove: true, requestId: "r2", teammate: "Neore" });
    });

    it("reads the key of the row the ingest writes for the pause", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await openSession(device);
        const turn = (firstSeq: number, events: unknown[]) =>
            run(
                async (ctx) =>
                    await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events, firstSeq, sessionId: "host-s1", threadId, turnId: "t1" }),
            );

        await turn(0, [
            { kind: "turn_start", text: "go" },
            { kind: "permission_request", options: [{ kind: "allow_once", name: "Allow", optionId: "o1" }], requestId: "r1", tool: "Bash" },
        ]);

        const stream = await streamOf(threadId);

        // The row is written by the job the post scheduled, once the pause has stayed open through the grace period: run it as the scheduler would.
        await run(async (ctx) => await ctx.runMutation(raiseHostPermissionAlert, { pauseSeq: 1, requestId: "r1", streamId: stream._id }));

        const [notification] = await rows("notifications", { userId: ownerId });

        // The key the ingest writes is the one the phone job parses, and what it names is the thread's live stream.
        expect(parseHostPermissionKey(notification?.dedupeKey)).toStrictEqual({ streamId: stream._id });
        expect(await names(stream._id, threadId)).toMatchObject({ canApprove: true, requestId: "r1" });
    });
});

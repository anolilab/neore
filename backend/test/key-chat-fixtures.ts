/**
 * Fixtures for the suites of what an API key starts or sends on the person's computer (`acp/key-chats*.test.ts`): one account with a paired computer and a key, the
 * calls of the public API, and the computer's own posts. A suite keeps its own `vi.mock` calls and points each at a `*Mock` here; the modules under test are
 * imported on first use, after those mocks.
 */
import { lunoraTest } from "@lunora/testing";
import { vi } from "vitest";

import { MIN_KEY_START_PROTOCOL } from "../lunora/devices/lib/constants";
import { registeredApi, registerModule } from "./registered-api";
import { signedIn } from "./signed-in";

export type Row = Record<string, any>;

export const SWITCH = "ab".repeat(16);
export const WRITE = { computer_chats: ["write"] };
export const OFFERS = [{ agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" }];
export const CODEX = { agentKey: "codex", agentLabel: "Codex", folderId: "f1", folderLabel: "neore" };
/** A second agent for a key's chat to go to: Codex takes none of a key's prompts. */
export const GEMINI = { agentKey: "gemini", agentLabel: "Gemini CLI", folderId: "f1", folderLabel: "neore" };
/** What an agent reports that can load and fork its saved sessions. */
export const CAN_LOAD_AND_FORK = {
    groups: { sessions: { fork: { degradation: "none", supported: true }, load: { degradation: "none", supported: true } } },
    reportedAt: 1,
    version: 1,
};
export const REFUSED = [
    { kind: "turn_start", text: "Fix the build" },
    { error: "Claude Code is in a mode in which it does not ask you first.", kind: "turn_end", reason: "failed", stop: "agent_mode" },
];
export const MODEL = { kind: "model", model: "openai/gpt-4.1-mini" };

export const state = {
    apiKeyId: "",
    deviceId: "",
    harness: undefined as unknown as ReturnType<typeof lunoraTest>,
    manifests: 0,
    ownerId: "",
    requests: 0,
    secret: "",
};

const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
    context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null;

export const authHelpersMock = (original: object) => {
    return { ...original, getSessionUser: sessionFrom, getSessionUserForQuery: sessionFrom, getSessionUserForQueryLite: sessionFrom };
};

const registry = new Map<string, unknown>();

export const internalMock = (original: object) => registeredApi(original as never, registry);

export const keyChatFixtures = async () => {
    const keyBytes = new Uint8Array(32);

    crypto.getRandomValues(keyBytes);
    vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

    const { default: schema } = await import("../lunora/schema");
    const devices = await import("../lunora/devices/functions");
    const { signDevicePayload } = await import("../lunora/devices/lib/signing");
    const { admitHostMcpRequest } = await import("../lunora/acp/connected-servers");
    const { applyHostEvents } = await import("../lunora/acp/ingest");
    const { sendWithKey, startWithKey } = await import("../lunora/acp/key-chats");
    const { sendToHost } = await import("../lunora/acp/send");
    const { commitHostSwitchHandler } = await import("../lunora/acp/switch");
    const { agentSwitchOf } = await import("../lunora/agent/agent-switch-logic");

    registerModule(registry, "acp_calls", await import("../lunora/acp/calls"));
    registerModule(registry, "acp_ingest", await import("../lunora/acp/ingest"));
    registerModule(registry, "agent_streams", await import("../lunora/agent/streams"));
    registerModule(registry, "chat_streaming_persistent_library", await import("../lunora/chat/streaming/persistent/library"));
    registerModule(registry, "lib_shard_routes", await import("../lunora/lib/shard-routes"));
    registerModule(registry, "lib_shard_housekeeping", await import("../lunora/lib/shard-housekeeping"));

    const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await state.harness.run(work)) as T;
    const rows = async (table: string, where: Row = {}): Promise<Row[]> =>
        await run(async (ctx) => {
            const { page } = await ctx.db[table].findMany({ where });

            return page as Row[];
        });
    /** The oldest row there is. */
    const firstRow = async (table: string, where: Row = {}): Promise<Row> => {
        const [row] = await rows(table, where);

        return row as Row;
    };
    const patch = async (table: string, id: string, fields: Row): Promise<void> => {
        await run(async (ctx) => await ctx.db.patch(table, id, fields));
    };
    /** An internal mutation, as another function calls it. */
    const internally = async (procedure: unknown, args: unknown): Promise<unknown> => await run(async (ctx) => await ctx.runMutation(procedure, args));
    const insertUser = async (): Promise<string> =>
        await run(
            async (ctx) =>
                (await ctx.db.insert("user", {
                    createdAt: 0,
                    email: `u${String(Math.random())}@example.com`,
                    emailVerified: true,
                    name: "U",
                    updatedAt: 0,
                })) as string,
        );
    const insertKey = async (referenceId: string, permissions: unknown, more: Row = {}): Promise<string> =>
        await run(
            async (ctx) =>
                (await ctx.db.insert("apikey", {
                    configId: "default",
                    createdAt: 0,
                    enabled: true,
                    key: `hash-${String(Math.random())}`,
                    name: "CI",
                    permissions: JSON.stringify(permissions),
                    referenceId,
                    updatedAt: 0,
                    ...more,
                })) as string,
        );

    /** The computer reports itself, as its app does on every change of a switch. */
    const report = async (fields: Row = {}): Promise<void> => {
        state.manifests += 1;

        const payload = JSON.stringify({
            acpOffers: OFFERS,
            deviceId: state.deviceId,
            issuedAt: Date.now() + state.manifests,
            keyStarts: SWITCH,
            kind: "manifest",
            protocol: MIN_KEY_START_PROTOCOL,
            tools: [],
            v: 1,
            ...fields,
        });

        await signedIn(state.harness, state.ownerId).mutation(
            devices.updateDeviceManifest as never,
            { deviceId: state.deviceId, payload, signature: await signDevicePayload(state.secret, "manifest", payload) } as never,
        );
    };

    const start = async (fields: Row = {}): Promise<Row> => {
        state.requests += 1;

        return (await internally(startWithKey, {
            agentKey: "claude",
            apiKeyId: state.apiKeyId,
            deviceId: state.deviceId,
            folderId: "f1",
            requestId: `r${String(state.requests)}`,
            text: "Fix the build",
            userId: state.ownerId,
            ...fields,
        } as never)) as Row;
    };
    const send = async (threadId: string, fields: Row = {}): Promise<Row> => {
        state.requests += 1;

        return (await internally(sendWithKey, {
            apiKeyId: state.apiKeyId,
            requestId: `r${String(state.requests)}`,
            text: "And the tests",
            threadId,
            userId: state.ownerId,
            ...fields,
        } as never)) as Row;
    };
    const refusedStart = async (fields: Row = {}): Promise<unknown> => {
        try {
            await start(fields);

            return undefined;
        } catch (error) {
            return (error as { data?: { code?: string } }).data?.code ?? error;
        }
    };
    const envelopeOf = (call: Row): Row => JSON.parse(call.envelope as string) as Row;
    const callsOf = async (toolName: string): Promise<Row[]> => {
        const calls = await rows("deviceCalls", { toolName });

        return calls.toSorted((a, b) => a.createdAt - b.createdAt);
    };
    /** The first message of `role` in the chat, but for one already known. */
    const messageOf = async (threadId: string, role: string, known?: string): Promise<Row> => {
        const messages = await rows("messages", { threadId });

        return messages.find((row) => row._id !== known && row.message?.role === role) as Row;
    };

    const firstCall = async (toolName: string): Promise<Row> => {
        const [call] = await callsOf(toolName);

        return call as Row;
    };

    const clear = async (table: string): Promise<void> => {
        const all = await rows(table);

        for (const { _id } of all) {
            await run(async (ctx) => await ctx.db.delete(table, _id));
        }
    };

    /** The turn is over and the session free, as after the computer's own `turn_end`; the calls it took are gone. */
    const settle = async (): Promise<void> => {
        const [streams, sessions] = [await rows("persistentStreams"), await rows("acpSessions")];

        for (const { _id } of streams) {
            await patch("persistentStreams", _id as string, { hostState: "ended", status: "done" });
        }

        for (const { _id } of sessions) {
            await patch("acpSessions", _id as string, { status: "idle" });
        }

        await clear("deviceCalls");
    };

    /** The computer's posts of the turn a send began. */
    const post = async ({ streamId, threadId }: Row, events: Row[], firstSeq = 0): Promise<void> => {
        const [stream] = await rows("persistentStreams", { _id: streamId });
        const session = await newestSession(threadId as string);

        await internally(applyHostEvents, {
            deviceId: state.deviceId,
            events,
            firstSeq,
            sessionId: session.hostSessionId,
            threadId,
            turnId: stream!.hostTurnId,
        } as never);
    };
    /** The agent answered the turn, so it holds the prompt. */
    const answered = async (sent: Row): Promise<void> => {
        await post(sent, [
            { kind: "turn_start", text: "x" },
            { kind: "text", text: "Done." },
            { kind: "turn_end", reason: "finished" },
        ]);
        await settle();
    };
    /** The agent got nothing of the turn: it is in a mode in which it does not ask. */
    const getsRefused = async (sent: Row): Promise<void> => {
        await post(sent, REFUSED);
        await settle();
    };
    const newestSession = async (threadId: string): Promise<Row> => {
        const all = await rows("acpSessions", { threadId });

        return all.toSorted((a, b) => a._creationTime - b._creationTime).at(-1) as Row;
    };
    const patchNewest = async (threadId: string, fields: Row): Promise<void> => {
        const { _id } = await newestSession(threadId);

        await patch("acpSessions", _id as string, fields);
    };
    /** The person's own message. */
    const typed = async (threadId: string, fields: Row = {}): Promise<Row> => {
        state.requests += 1;

        const sent = (await internally(sendToHost, {
            plan: "free",
            requestId: `t${String(state.requests)}`,
            text: "Now lint it",
            threadId,
            userId: state.ownerId,
            ...fields,
        } as never)) as Row;

        return { ...sent, threadId };
    };
    const switchTo = async (threadId: string, target: Row): Promise<string> => {
        state.requests += 1;

        return await run(async (ctx) => {
            const { forkedThreadId } = await commitHostSwitchHandler({ ...ctx, log: { event: () => {} } } as never, {
                clientId: `s${String(state.requests)}`,
                target: target as never,
                threadId: threadId as never,
                userId: state.ownerId,
            });

            return forkedThreadId ?? threadId;
        });
    };
    const agent = ({ agentKey, folderId }: Row): Row => {
        return { agentKey, folderId, hostId: state.deviceId, kind: "host" };
    };
    const dividersOf = async (threadId: string): Promise<Row[]> => {
        const all = await rows("messages", { threadId });

        return all.toSorted((a, b) => a.order - b.order || a.stepOrder - b.stepOrder).flatMap((row) => (agentSwitchOf(row as never) as Row | undefined) ?? []);
    };
    const newestDivider = async (threadId: string): Promise<Row> => {
        const all = await dividersOf(threadId);

        return all.at(-1) as Row;
    };
    const textOf = async (): Promise<string> => {
        const calls = await callsOf("acp_send");

        return envelopeOf(calls.at(-1) as Row).input.text as string;
    };
    const asksAlways = async (threadId: string): Promise<boolean> => {
        const { hostSessionId } = await newestSession(threadId);
        const admitted = (await internally(admitHostMcpRequest, { deviceId: state.deviceId, sessionId: hostSessionId } as never)) as Row;

        return admitted.asksAlways as boolean;
    };
    /** A new harness with its computer and key, before each test. */
    const reset = async (): Promise<void> => {
        state.harness = lunoraTest(schema as never, {} as never);
        state.ownerId = await insertUser();

        const made = (await signedIn(state.harness, state.ownerId).mutation(
            devices.registerDevice as never,
            { name: "Laptop", platform: "macos" } as never,
        )) as {
            deviceId: string;
            secret: string;
        };

        state.deviceId = made.deviceId;
        state.secret = made.secret;
        await report();
        state.apiKeyId = await insertKey(state.ownerId, WRITE);
    };

    return {
        agent,
        answered,
        asksAlways,
        callsOf,
        clear,
        dividersOf,
        envelopeOf,
        firstCall,
        firstRow,
        getsRefused,
        insertKey,
        insertUser,
        internally,
        messageOf,
        newestDivider,
        newestSession,
        patch,
        patchNewest,
        post,
        refusedStart,
        report,
        reset,
        rows,
        run,
        send,
        settle,
        start,
        switchTo,
        textOf,
        typed,
    };
};

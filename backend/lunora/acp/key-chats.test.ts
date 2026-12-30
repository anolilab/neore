/**
 * What an API key starts or sends on the person's computer: signed as the key's, marked as nobody's typing, held to the switch and the cap, and refused in every
 * case a start or a send of the person's own is. A refused start leaves nothing behind.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signedIn } from "../../test/signed-in";
import { MIN_KEY_START_PROTOCOL } from "../devices/lib/constants";
import { hasNotTypedMarks, notTypedMarksOfMessage } from "../lib/not-typed-text";
import { MAX_KEY_TURNS_PER_DEVICE } from "./lib/key-origin";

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
const devices = await import("../devices/functions");
const { apiKeyNameOf } = await import("../chat/lib/attached-text");
const { patchRow } = await import("../lib/patch");
const { rerunIdOf, rerunPromptOf } = await import("./lib/stopped-turn");
const { signDevicePayload } = await import("../devices/lib/signing");
const { admitHostMcpRequest } = await import("./connected-servers");
const { applyHostEvents } = await import("./ingest");
const { sendWithKey, startWithKey } = await import("./key-chats");
const remote = await import("./remote");
const { sendToHost } = await import("./send");
const { clearHostSessionHandler, commitHostSwitchHandler } = await import("./switch");
const { agentSwitchOf } = await import("../agent/agent-switch-logic");
const { onAcpCallEnded } = await import("./lib/calls");
const { KEY_REFUSALS } = await import("./lib/key-origin");
const { expireHostStream } = await import("./lib/reap");
const { endUnopenedSession } = await import("./calls");
const { queueHostTurn } = await import("./lib/send-turn");
const { openHostSession } = await import("./lib/start-session");
const { rerunKeyName } = await import("./usage-limit-offer");

registerModule(registry, "acp_calls", await import("./calls"));
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

type Row = Record<string, any>;

const SWITCH = "ab".repeat(16);
const WRITE = { computer_chats: ["write"] };
const OFFERS = [{ agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" }];
const CODEX = { agentKey: "codex", agentLabel: "Codex", folderId: "f1", folderLabel: "neore" };
/** What an agent reports that can load and fork its saved sessions. */
const CAN_LOAD_AND_FORK = {
    groups: { sessions: { fork: { degradation: "none", supported: true }, load: { degradation: "none", supported: true } } },
    reportedAt: 1,
    version: 1,
};

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;
let deviceId: string;
let secret: string;
let apiKeyId: string;
let requests = 0;
let manifests = 0;

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;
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
    manifests += 1;

    const payload = JSON.stringify({
        acpOffers: OFFERS,
        deviceId,
        issuedAt: Date.now() + manifests,
        keyStarts: SWITCH,
        kind: "manifest",
        protocol: MIN_KEY_START_PROTOCOL,
        tools: [],
        v: 1,
        ...fields,
    });

    await signedIn(harness, ownerId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );
};

const start = async (fields: Row = {}): Promise<Row> => {
    requests += 1;

    return (await internally(startWithKey, {
        agentKey: "claude",
        apiKeyId,
        deviceId,
        folderId: "f1",
        requestId: `r${String(requests)}`,
        text: "Fix the build",
        userId: ownerId,
        ...fields,
    } as never)) as Row;
};
const send = async (threadId: string, fields: Row = {}): Promise<Row> => {
    requests += 1;

    return (await internally(sendWithKey, {
        apiKeyId,
        requestId: `r${String(requests)}`,
        text: "And the tests",
        threadId,
        userId: ownerId,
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
        deviceId,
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
const REFUSED = [
    { kind: "turn_start", text: "Fix the build" },
    { error: "Claude Code is in a mode in which it does not ask you first.", kind: "turn_end", reason: "failed", stop: "agent_mode" },
];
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
    requests += 1;

    const sent = (await internally(sendToHost, {
        plan: "free",
        requestId: `t${String(requests)}`,
        text: "Now lint it",
        threadId,
        userId: ownerId,
        ...fields,
    } as never)) as Row;

    return { ...sent, threadId };
};
const switchTo = async (threadId: string, target: Row): Promise<string> => {
    requests += 1;

    return await run(async (ctx) => {
        const { forkedThreadId } = await commitHostSwitchHandler({ ...ctx, log: { event: () => {} } } as never, {
            clientId: `s${String(requests)}`,
            target: target as never,
            threadId: threadId as never,
            userId: ownerId,
        });

        return forkedThreadId ?? threadId;
    });
};
const agent = ({ agentKey, folderId }: Row): Row => {
    return { agentKey, folderId, hostId: deviceId, kind: "host" };
};
const MODEL = { kind: "model", model: "openai/gpt-4.1-mini" };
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
    const admitted = (await internally(admitHostMcpRequest, { deviceId, sessionId: hostSessionId } as never)) as Row;

    return admitted.asksAlways as boolean;
};

beforeEach(async () => {
    harness = lunoraTest(schema as never, {} as never);
    ownerId = await insertUser();

    const made = (await signedIn(harness, ownerId).mutation(devices.registerDevice as never, { name: "Laptop", platform: "macos" } as never)) as {
        deviceId: string;
        secret: string;
    };

    ({ deviceId, secret } = made);
    await report();
    apiKeyId = await insertKey(ownerId, WRITE);
});

afterEach(() => {
    harness.close();
});

describe("a chat a key starts", () => {
    it("signs the origin into both calls, under a version an older app refuses", async () => {
        await start();

        const [opened] = await callsOf("acp_start");
        const [sent] = await callsOf("acp_send");

        for (const [call, startsChat] of [
            [opened, true],
            // Only the start makes the chat: the computer believes it of nothing else.
            [sent, false],
        ] as const) {
            expect(envelopeOf(call!)).toMatchObject({ origin: { keyName: "CI", kind: "api_key", startsChat, switchId: SWITCH }, v: 2 });
            // The origin says it all, and the computer marks the session once the prompt leaves.
            expect(envelopeOf(call!).taintedBy).toStrictEqual([]);
            expect(call).toMatchObject({ apiKeyId });
        }
    });

    it("saves the prompt as nobody's typing, under the key's name, and marks the chat for good", async () => {
        const { messageId, threadId } = await start();
        const [message] = await rows("messages", { _id: messageId });
        const [thread] = await rows("threads", { _id: threadId });
        const [part] = message!.message.content as Row[];

        expect(part!.providerOptions.neore).toMatchObject({ apiKey: "CI", outsideAgent: true });
        expect(message!.typedText).toBeUndefined();
        expect(thread!.othersWordsAt).toBeTypeOf("number");
    });

    it("answers a repeat of the same request with the first chat, and refuses the id for another one", async () => {
        const first = await start({ requestId: "same" });

        await expect(start({ requestId: "same" })).resolves.toStrictEqual({ ...first, duplicate: true });
        await expect(refusedStart({ requestId: "same", text: "Something else" })).resolves.toBe("HOST_START_ID_REUSED");
        await expect(rows("threads")).resolves.toHaveLength(1);
    });

    it("gives a request id that comes again after a day a chat and a session of its own", async () => {
        const first = await start({ requestId: "same" });

        await settle();

        await clear("idempotencyClaims");

        const second = await start({ requestId: "same" });
        const sessions = await rows("acpSessions");

        expect(second.threadId).not.toBe(first.threadId);
        expect(new Set(sessions.map(({ hostSessionId }) => hostSessionId as string)).size).toBe(2);
    });

    it.each([
        ["", "HOST_START_EMPTY"],
        ["\u{200B}", "HOST_START_EMPTY"],
        ["x".repeat(30_001), "HOST_START_TOO_LARGE"],
    ])("says of a message that cannot go why (%#)", async (text, code) => {
        await expect(refusedStart({ text })).resolves.toBe(code);
        await expect(rows("threads")).resolves.toHaveLength(0);
    });

    it.each<[string, () => Promise<Row | void>, string]>([
        ["the switch is off on the computer", async () => await report({ keyStarts: null }), "HOST_START_KEY_STARTS_OFF"],
        [
            "the web switched it off",
            async () => {
                await signedIn(harness, ownerId).mutation(devices.switchOffKeyStarts as never, { deviceId } as never);
            },
            "HOST_START_KEY_STARTS_OFF",
        ],
        ["the app is too old", async () => await report({ protocol: MIN_KEY_START_PROTOCOL - 1 }), "HOST_START_OUTDATED"],
        ["the computer is a server", async () => await patch("devices", deviceId, { transport: "headless" }), "HOST_START_OUTDATED"],
        ["the computer is offline", async () => await patch("devices", deviceId, { lastSeenAt: 1 }), "HOST_START_OFFLINE"],
        [
            "the folder is not approved there",
            async () => {
                return { folderId: "f2" };
            },
            "HOST_START_NOT_APPROVED",
        ],
        [
            "the key may only read",
            async () => {
                return { apiKeyId: await insertKey(ownerId, { computer_chats: ["read"] }) };
            },
            "HOST_START_KEY_REVOKED",
        ],
        [
            "the key has other scopes",
            async () => {
                return { apiKeyId: await insertKey(ownerId, { chat: ["read", "write"] }) };
            },
            "HOST_START_KEY_REVOKED",
        ],
        ["the key has expired", async () => await patch("apikey", apiKeyId, { expiresAt: 1 }), "HOST_START_KEY_REVOKED"],
        ["the key is switched off", async () => await patch("apikey", apiKeyId, { enabled: false }), "HOST_START_KEY_REVOKED"],
        [
            "the key is another account's",
            async () => {
                return { apiKeyId: await insertKey(await insertUser(), WRITE) };
            },
            "HOST_START_KEY_REVOKED",
        ],
    ])("is refused with nothing left behind when %s", async (_case, arrange, code) => {
        const fields = (await arrange()) ?? {};

        await expect(refusedStart(fields)).resolves.toBe(code);

        for (const table of ["threads", "acpSessions", "deviceCalls", "persistentStreams"]) {
            await expect(rows(table)).resolves.toHaveLength(0);
        }
    });

    it("is refused on another account's computer", async () => {
        const stranger = await insertUser();
        const strangersKey = await insertKey(stranger, WRITE);

        await expect(refusedStart({ apiKeyId: strangersKey, userId: stranger })).resolves.toBe("HOST_START_NOT_APPROVED");
    });

    it("is refused where the project's organization allows no agent on a computer, and taken once it does", async () => {
        const { organizationId, policyId, projectId } = await run(async (ctx) => {
            const organization = (await ctx.db.insert("organization", { createdAt: 0, name: "Acme", slug: "acme" })) as string;

            await ctx.db.insert("member", { createdAt: 0, organizationId: organization, role: "owner", userId: ownerId });

            return {
                organizationId: organization,
                policyId: (await ctx.db.insert("organizationPolicies", {
                    document: JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }),
                    organizationId: organization,
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: 1,
                })) as string,
                projectId: (await ctx.db.insert("projects", {
                    createdAt: 0,
                    organizationId: organization,
                    title: "P",
                    updatedAt: 0,
                    userId: ownerId,
                })) as string,
            };
        });

        await expect(refusedStart({ projectId })).resolves.toBe("HOST_START_NOT_ALLOWED");
        await expect(rows("threads")).resolves.toHaveLength(0);

        await patch("organizationPolicies", policyId, { document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }) });

        const { threadId } = await start({ projectId });

        await expect(rows("threads", { _id: threadId })).resolves.toMatchObject([{ organizationId, projectId }]);
    });

    it("comes on again only from the computer's window after the web switched it off", async () => {
        await signedIn(harness, ownerId).mutation(devices.switchOffKeyStarts as never, { deviceId } as never);
        // The same switch-on, reported again: still off.
        await report();
        await expect(refusedStart()).resolves.toBe("HOST_START_KEY_STARTS_OFF");

        await report({ keyStarts: "cd".repeat(16) });
        await expect(start()).resolves.toMatchObject({ threadId: expect.any(String) });
    });
});

describe("a message a key sends", () => {
    it("is refused in a chat that is not the person's own open chat on a computer", async () => {
        const { threadId } = await start();

        await settle();

        const stranger = await insertUser();
        const other = { apiKeyId: await insertKey(stranger, WRITE), userId: stranger };

        await expect(send(threadId, other)).resolves.toStrictEqual({ refused: "not_found" });

        for (const [fields, refused] of [
            [{ runner: undefined }, "not_found"],
            [{ deleted: true }, "not_found"],
            [{ lockedAt: 1 }, "not_found"],
            [{ teamId: "team" }, "shared"],
        ] as const) {
            const [before] = await rows("threads", { _id: threadId });

            await run(async (ctx) => {
                const { _creationTime, _id, ...rest } = before as Row;

                await ctx.db.replace(
                    "threads",
                    threadId,
                    Object.fromEntries(Object.entries({ ...rest, ...fields }).filter(([, value]) => value !== undefined)),
                );
            });
            await expect(send(threadId)).resolves.toStrictEqual({ refused });
            await run(async (ctx) => {
                const { _creationTime, _id, ...rest } = before as Row;

                await ctx.db.replace("threads", threadId, rest);
            });
        }

        await expect(send(threadId)).resolves.toMatchObject({ threadId });
    });

    it("waits for nobody: a running turn refuses it", async () => {
        const { threadId } = await start();

        await expect(send(threadId)).resolves.toStrictEqual({ refused: "turn_running" });
    });

    it("does not say it starts the chat, so the computer leaves the person's mode alone", async () => {
        const { threadId } = await start();

        await settle();
        await send(threadId);

        expect(envelopeOf(await firstCall("acp_send")).origin).toMatchObject({ startsChat: false });
    });
});

describe("how many turns of keys one computer has", () => {
    it("is held to the same number the computer holds", () => {
        const desktop = readFileSync(join(import.meta.dirname, "../../../apps/desktop/src/acp/key-prompts.ts"), "utf8");

        expect(desktop).toContain(`export const MAX_KEY_TURNS = ${String(MAX_KEY_TURNS_PER_DEVICE)};`);
    });

    it("refuses one more start and one more message, and takes them again once a turn is over", async () => {
        const { threadId } = await start();

        await settle();

        for (let index = 0; index < MAX_KEY_TURNS_PER_DEVICE; index += 1) {
            await start();

            // The computer took the calls: only its turns count here, not its open calls.
            await clear("deviceCalls");
        }

        await expect(refusedStart()).resolves.toBe("HOST_START_KEY_TURNS_FULL");
        await expect(send(threadId)).resolves.toStrictEqual({ refused: "key_turns_full" });

        await settle();
        await expect(send(threadId)).resolves.toMatchObject({ threadId });
    });
});

describe("a key that goes while its call waits", () => {
    const claim = async (call: Row): Promise<Row> =>
        (await signedIn(harness, ownerId).mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId } as never)) as Row;

    it.each<[string, () => Promise<void>, string]>([
        ["is deleted", async () => await run(async (ctx) => await ctx.db.delete("apikey", apiKeyId)), "key_revoked"],
        ["loses the scope", async () => await patch("apikey", apiKeyId, { permissions: JSON.stringify({ chat: ["write"] }) }), "key_revoked"],
        ["finds the switch off", async () => await report({ keyStarts: null }), "key_starts_off"],
    ])("reaches no computer when it %s, and the turn says why", async (_case, happen, refusal) => {
        const { streamId } = await start();

        await happen();
        await expect(claim(await firstCall("acp_send"))).resolves.toStrictEqual({ claimed: false });

        const [stream] = await rows("persistentStreams", { _id: streamId });

        expect(stream).toMatchObject({ hostKeyRefusal: refusal, hostState: "ended", status: "error" });
        // Nothing of the key's reached the agent: the chat is as it was.
        await expect(firstRow("acpSessions")).resolves.not.toHaveProperty("keyPrompted");
    });

    it("is handed out while the key holds", async () => {
        await start();
        await expect(claim(await firstCall("acp_start"))).resolves.toStrictEqual({ claimed: true });
    });
});

describe("what a key's prompt leaves on the chat", () => {
    const admitted = async (threadId: string): Promise<Row> => {
        const all = await rows("acpSessions", { threadId });
        const sessions = all.toSorted((a, b) => a._creationTime - b._creationTime);

        return (await internally(admitHostMcpRequest, { deviceId, sessionId: sessions.at(-1)!.hostSessionId } as never)) as Row;
    };

    it("keeps every request of the session in the computer's window, a typed prompt's too", async () => {
        const { threadId } = await start();

        await settle();
        await typed(threadId);

        const envelope = envelopeOf(await firstCall("acp_send"));

        // The person's own call, under the taint the key's left.
        expect(envelope).toMatchObject({ taintedBy: ["web"], v: 1 });
        expect(envelope.origin).toBeUndefined();

        const [session] = await rows("acpSessions", { threadId });
        const [stream] = await rows("persistentStreams", { status: "pending" });

        await internally(applyHostEvents, {
            deviceId,
            events: [
                { kind: "turn_start", text: "Now lint it" },
                {
                    kind: "permission_request",
                    options: [
                        { kind: "allow_once", name: "Allow", optionId: "y" },
                        { kind: "reject_once", name: "Reject", optionId: "n" },
                    ],
                    requestId: "q1",
                    tool: "Run lint",
                },
            ],
            firstSeq: 0,
            sessionId: session!.hostSessionId,
            threadId,
            turnId: stream!.hostTurnId,
        } as never);

        const pending = (await signedIn(harness, ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)) as Row[];

        expect(pending).toMatchObject([{ options: [{ optionId: "n" }], tainted: true }]);
        await expect(
            signedIn(harness, ownerId).mutation(remote.answerHostPermission as never, { optionId: "y", requestId: "q1", threadId } as never),
        ).rejects.toThrow("only be allowed on your computer");
    });

    it("has the agent ask about every call to a server of the person's, until a /clear", async () => {
        const { threadId } = await start();

        await settle();
        await expect(admitted(threadId)).resolves.toMatchObject({ asksAlways: true });

        await run(async (ctx) => {
            const thread = await ctx.db.get("threads", threadId);

            // A resumed or switched session of the same chat keeps it; one that starts clean does not.
            await clearHostSessionHandler({ ...ctx, log: { event: () => {} }, now: Date.now() } as never, {
                clientId: "c1",
                threadId: thread._id,
                userId: ownerId,
            });
        });
        await expect(admitted(threadId)).resolves.toMatchObject({ asksAlways: false });
    });

    it("never counts as typed by the owner, whoever says so", async () => {
        const claims = async (threadId: string): Promise<unknown[]> => {
            const messages = await rows("messages", { threadId });

            return messages.filter(({ message }) => message.role === "user").map(({ typedHere }) => typedHere as unknown);
        };
        const first = await start();
        const { hostSessionId } = await newestSession(first.threadId);
        const [stream] = await rows("persistentStreams", { _id: first.streamId });

        // Not by the computer's word.
        await internally(applyHostEvents, {
            deviceId,
            events: [{ kind: "turn_start", text: "Fix the build" }],
            firstSeq: 0,
            sessionId: hostSessionId,
            threadId: first.threadId,
            turnId: stream!.hostTurnId,
            typed: true,
        } as never);
        await settle();
        await send(first.threadId);
        await settle();
        await expect(claims(first.threadId)).resolves.toStrictEqual([undefined, undefined]);

        // Nor when the person sends it again, or an edit of it: a client that says they typed it means the box it was put back into.
        await typed(first.threadId, { fromMessageId: first.messageId, typed: true });
        await settle();
        await expect(claims(first.threadId)).resolves.toStrictEqual([undefined, undefined, undefined]);

        await typed(first.threadId, { typed: true });
        await expect(claims(first.threadId)).resolves.toStrictEqual([undefined, undefined, undefined, true]);
    });

    it("is not typed by the word of who queues it", async () => {
        const { threadId } = await start();
        const session = await newestSession(threadId);
        const byKey = { key: { apiKeyId, name: "CI" } };

        for (const fields of [byKey, { sentAgainFrom: "CI" }]) {
            await settle();

            const queued = await run(
                async (ctx) =>
                    await queueHostTurn(
                        ctx as never,
                        { key: undefined, session, text: "x", threadId, typed: true, userId: ownerId, ...fields } as never,
                        Date.now(),
                    ),
            );

            const [saved] = await rows("messages", { _id: (queued as Row).messageId });

            expect(saved).toMatchObject({ text: "x" });
            expect(saved).not.toHaveProperty("typedHere");
        }
    });

    it("does not become typed when the person edits or sends it again", async () => {
        const { messageId, threadId } = await start();

        await settle();
        await typed(threadId, { fromMessageId: messageId });

        const edited = await messageOf(threadId, "user", messageId);

        expect(hasNotTypedMarks(notTypedMarksOfMessage(edited.message as never))).toBe(true);
        expect(apiKeyNameOf(edited.message as never)).toBe("CI");
    });

    it("stays the key's words when the person runs it again after a usage limit, and is theirs to send", async () => {
        const { messageId, threadId } = await start();
        const reply = await run(
            async (ctx) =>
                (await ctx.db.insert("messages", {
                    message: { content: "limit", role: "assistant" },
                    order: 0,
                    status: "success",
                    stepOrder: 1,
                    text: "limit",
                    threadId,
                    tool: false,
                    userId: ownerId,
                })) as string,
        );

        await settle();
        // Nothing of the key's reached the agent, so only the text itself can mark the session.
        const [session] = await rows("acpSessions", { threadId });

        await run(async (ctx) => await patchRow(ctx.db, "acpSessions", session as never, { keyPrompted: undefined }));
        await typed(threadId, { notTyped: undefined, requestId: rerunIdOf(messageId, reply), text: "Fix the build" });

        const again = await messageOf(threadId, "user", messageId);
        const envelope = envelopeOf(await firstCall("acp_send"));

        expect(apiKeyNameOf(again.message as never)).toBe("CI");
        expect(hasNotTypedMarks(notTypedMarksOfMessage(again.message as never))).toBe(true);
        expect(envelope).toMatchObject({ taintedBy: ["web"], v: 1 });
        expect(envelope.origin).toBeUndefined();

        // Only a chat of the person's own is read for it.
        const stranger = await insertUser();

        await expect(run(async (ctx) => await rerunPromptOf(ctx, rerunIdOf(messageId, reply), stranger))).resolves.toBeNull();

        // A cloud model that runs it again asks for the name alone.
        const nameFor = async (requestId: string, userId: string): Promise<unknown> =>
            await run(async (ctx) => await ctx.runQuery(rerunKeyName, { requestId, userId }));

        await expect(nameFor(rerunIdOf(messageId, reply), ownerId)).resolves.toBe("CI");
        await expect(nameFor(rerunIdOf(messageId, reply), stranger)).resolves.toBeNull();
        await expect(nameFor("another", ownerId)).resolves.toBeNull();
    });
});

describe("a prompt the computer did not hand over", () => {
    const sessionOf = async (threadId: string): Promise<Row> => await firstRow("acpSessions", { threadId });

    it("keeps the reason on the turn, and the computer's words in the chat", async () => {
        const sent = await start();

        await post(sent, REFUSED);

        const [ended] = await rows("persistentStreams", { _id: sent.streamId });
        const reply = await messageOf(sent.threadId, "assistant");

        expect(ended).toMatchObject({ hostKeyRefusal: "agent_mode", status: "error" });
        expect(reply.error).toContain("does not ask you first");
    });

    it("leaves the session unmarked, in one post or in two, until one reaches the agent", async () => {
        const first = await start();
        const { threadId } = first;

        await expect(sessionOf(threadId)).resolves.toMatchObject({ keyPrompted: true });
        await post(first, REFUSED);
        await expect(sessionOf(threadId)).resolves.not.toHaveProperty("keyPrompted");

        await settle();

        const second = await send(threadId);

        await expect(sessionOf(threadId)).resolves.toMatchObject({ keyPrompted: true });
        await post(second, [
            { kind: "turn_start", text: "And the tests" },
            { kind: "text", text: "Done." },
            { kind: "turn_end", reason: "finished" },
        ]);
        await settle();
        // The agent holds the second: a third that is refused takes nothing back.
        await post(await send(threadId), REFUSED);
        await expect(sessionOf(threadId)).resolves.toMatchObject({ keyPrompted: true });
    });

    it("keeps the mark when the agent had it, and was stopped for leaving its mode", async () => {
        const sent = await start();

        await post(sent, [
            { kind: "turn_start", text: "Fix the build" },
            { kind: "text", text: "On it." },
            { error: "It left its mode.", kind: "turn_end", reason: "failed", stop: "agent_mode_left" },
        ]);

        const [ended] = await rows("persistentStreams", { _id: sent.streamId });

        expect(ended).toMatchObject({ hostKeyRefusal: "agent_mode_left", status: "error" });
        await expect(sessionOf(sent.threadId)).resolves.toMatchObject({ keyPrompted: true });
    });

    it("still owes the agent the conversation that was to go with it, and only that", async () => {
        const sent = await start();

        await patch("persistentStreams", sent.streamId, { carriesHandoff: true });
        await post(sent, REFUSED.slice(0, 1));
        await expect(sessionOf(sent.threadId)).resolves.toMatchObject({ handoffSentAt: expect.any(Number) });

        await post(sent, REFUSED.slice(1), 1);
        await expect(sessionOf(sent.threadId)).resolves.not.toHaveProperty("handoffSentAt");

        // What an earlier turn handed over stays handed over.
        await settle();
        const { _id } = await sessionOf(sent.threadId);

        await patch("acpSessions", _id as string, { handoffSentAt: 5 });
        await post(await send(sent.threadId), REFUSED);
        await expect(sessionOf(sent.threadId)).resolves.toMatchObject({ handoffSentAt: 5 });
    });
});

describe("whether the agent ever had a key's prompt", () => {
    const patchCall = async (toolName: string, fields: Row): Promise<void> => {
        const { _id } = await firstCall(toolName);

        await patch("deviceCalls", _id as string, fields);
    };
    const claimed = async (toolName: string): Promise<void> => await patchCall(toolName, { claimedAt: Date.now(), claimId: "w1", status: "claimed" });
    const lapsed = async (toolName: string): Promise<void> => await patchCall(toolName, { claimedAt: 1, claimId: "w1", status: "pending" });
    const claim = async (toolName: string): Promise<void> => {
        const { _id: callId } = await firstCall(toolName);

        await signedIn(harness, ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId: "w2", deviceId } as never);
    };
    const stop = async (threadId: string, fields: Row = {}): Promise<void> => {
        await signedIn(harness, ownerId).mutation(remote.cancelHostTurn as never, { threadId, ...fields } as never);
    };
    const close = async (threadId: string): Promise<void> => {
        const { hostSessionId } = await newestSession(threadId);

        await internally(applyHostEvents, { close: true, deviceId, events: [], sessionId: hostSessionId } as never);
    };
    const ends = async (toolName: string, end: Row): Promise<void> => {
        const call = await firstCall(toolName);

        await run(async (ctx) => await onAcpCallEnded({ ...ctx, now: Date.now() } as never, call as never, end as never, Date.now()));
    };
    const reaped = async ({ streamId }: Row): Promise<void> => {
        const stream = await firstRow("persistentStreams", { _id: streamId });

        await run(async (ctx) => await expireHostStream(ctx as never, stream as never, Date.now()));
    };
    const graceOver = async (threadId: string): Promise<void> => {
        const { hostSessionId } = await newestSession(threadId);

        await internally(endUnopenedSession, { deviceId, hostSessionId } as never);
    };
    const opened = async (threadId: string): Promise<void> => await patchNewest(threadId, { status: "busy" });
    const DROPPED = [
        { kind: "turn_start", text: "x" },
        { error: "the agent did not start", kind: "turn_end", reason: "failed", stop: "not_sent" },
    ];

    it.each<[string, (sent: Row) => Promise<void>]>([
        ["the computer says its agent did not start", async ({ threadId }) => await close(threadId as string)],
        ["the computer dropped the message it held", async (sent) => await post(sent, DROPPED)],
        [
            "a Stop came before anybody claimed the call",
            async ({ threadId }) => {
                await opened(threadId as string);
                await stop(threadId as string);
            },
        ],
        ["the start was stopped and nobody had claimed the message", async ({ threadId }) => await stop(threadId as string, { start: true })],
        ["nobody claimed the call in time", async () => await ends("acp_send", { error: "host did not answer", status: "expired" })],
        ["nobody claimed the start in time", async () => await ends("acp_start", { error: "host did not answer", status: "expired" })],
        [
            "the computer signed that it refused the message",
            async () => {
                await claimed("acp_send");
                await ends("acp_send", { error: "this session has ended", signed: true, status: "failed" });
            },
        ],
        [
            "the computer signed that it refused the start",
            async () => {
                await claimed("acp_start");
                await ends("acp_start", { error: "key_starts_off", signed: true, status: "failed" });
            },
        ],
        ["the reaper found a call nobody claimed", async (sent) => await reaped(sent)],
        [
            "the start's grace ran out before anybody claimed the message",
            async ({ threadId }) => {
                await claimed("acp_start");
                await graceOver(threadId as string);
            },
        ],
        [
            "a Stop ended a turn that waited on the computer, which says so after it",
            async (sent) => {
                await opened(sent.threadId as string);
                await claimed("acp_send");
                await stop(sent.threadId as string);
                await expect(newestSession(sent.threadId as string)).resolves.toMatchObject({ keyPrompted: true });
                await post(sent, [
                    { kind: "turn_start", text: "x" },
                    { kind: "turn_end", reason: "cancelled", stop: "not_sent" },
                ]);
            },
        ],
    ])("is known not to be so when %s: the session is as it was", async (_case, happen) => {
        const sent = await start();

        await happen(sent);

        await expect(newestSession(sent.threadId as string)).resolves.not.toHaveProperty("keyPrompted");
        await expect(messageOf(sent.threadId as string, "user")).resolves.toMatchObject({ providerMetadata: { neore: { unreceived: true } } });
        await expect(firstRow("persistentStreams", { _id: sent.streamId })).resolves.toMatchObject({ hostState: "ended" });
    });

    it.each<[string, (sent: Row) => Promise<void>]>([
        [
            "a Stop came after the call was claimed",
            async ({ threadId }) => {
                await opened(threadId as string);
                await claimed("acp_send");
                await stop(threadId as string);
            },
        ],
        [
            "a Stop came after a claim that lapsed",
            async ({ threadId }) => {
                await opened(threadId as string);
                await lapsed("acp_send");
                await stop(threadId as string);
            },
        ],
        [
            "a claimed call was not answered in time",
            async () => {
                await claimed("acp_send");
                await ends("acp_send", { error: "host did not answer", status: "expired" });
            },
        ],
        [
            "the call was claimed, lapsed, and is refused on the second look",
            async () => {
                await lapsed("acp_send");
                await run(async (ctx) => await ctx.db.delete("apikey", apiKeyId));
                await claim("acp_send");
            },
        ],
        [
            "the start was claimed, lapsed, and is refused on the second look, with the message claimed too",
            async () => {
                await claimed("acp_send");
                await lapsed("acp_start");
                await run(async (ctx) => await ctx.db.delete("apikey", apiKeyId));
                await claim("acp_start");
            },
        ],
        [
            "a page says the computer refused it, and no signature does",
            async () => {
                await claimed("acp_send");
                await ends("acp_send", { error: "The device refused the request: expired", status: "failed" });
            },
        ],
        [
            "the reaper found a call that was claimed",
            async (sent) => {
                await claimed("acp_send");
                await reaped(sent);
            },
        ],
        [
            "only the start's grace ran out",
            async ({ threadId }) => {
                await claimed("acp_start");
                await claimed("acp_send");
                await graceOver(threadId as string);
            },
        ],
        [
            "the agent was heard of in the turn, whatever its end says",
            async (sent) => await post(sent, [DROPPED[0]!, { kind: "text", text: "On it." }, DROPPED[1]!]),
        ],
    ])("is not known when %s: the mark stays, and no refusal is told", async (_case, happen) => {
        const sent = await start();

        await happen(sent);

        await expect(newestSession(sent.threadId as string)).resolves.toMatchObject({ keyPrompted: true });

        const stream = await firstRow("persistentStreams", { _id: sent.streamId });

        expect(stream).toMatchObject({ hostState: "ended" });
        expect(stream).not.toHaveProperty("hostKeyRefusal");
        expect(JSON.stringify(await rows("messages", { threadId: sent.threadId }))).not.toContain("revoked");
    });

    it("is not asked of a late word once a newer turn ran under the same mark", async () => {
        const first = await start();
        const threadId = first.threadId as string;

        await opened(threadId);
        await claimed("acp_send");
        await stop(threadId);
        await settle();
        await answered(await send(threadId));
        await patch("persistentStreams", first.streamId as string, { hostEndReason: "stopped" });
        await post(first, [
            { kind: "turn_start", text: "x" },
            { kind: "turn_end", reason: "cancelled", stop: "not_sent" },
        ]);

        await expect(newestSession(threadId)).resolves.toMatchObject({ keyPrompted: true });
    });

    it("is said of every refusal in one table", () => {
        expect(Object.entries(KEY_REFUSALS).flatMap(([word, { reachedAgent }]) => (reachedAgent ? [word] : []))).toStrictEqual(["agent_mode_left"]);
    });
});

describe("a conversation that holds a key's prompts, handed to another agent", () => {
    beforeEach(async () => {
        await report({ acpOffers: [...OFFERS, CODEX] });
    });

    it("takes none that no agent ever took, not even back to the agent that was refused it", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await getsRefused(sent);
        await answered(await typed(threadId));

        for (const target of [CODEX, OFFERS[0]!]) {
            await switchTo(threadId, agent(target));
            await expect(newestSession(threadId)).resolves.not.toHaveProperty("keyPrompted");
            await expect(asksAlways(threadId)).resolves.toBe(false);

            const next = await typed(threadId, { text: "Go on" });
            const told = await textOf();

            expect(told).toContain("Now lint it");
            expect(told).not.toContain("Fix the build");
            await answered(next);
        }
    });

    it("takes the person's own that no agent took, and one an agent had, and marks the session that is handed that one", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await post(await typed(threadId), [
            { kind: "turn_start", text: "x" },
            { kind: "turn_end", reason: "failed", stop: "not_sent" },
        ]);
        await settle();
        await switchTo(threadId, agent(CODEX));

        await expect(newestSession(threadId)).resolves.toMatchObject({ agentKey: "codex", keyPrompted: true });
        await expect(asksAlways(threadId)).resolves.toBe(true);
        expect(envelopeOf(await firstCall("acp_start")).taintedBy).toContain("web");

        await typed(threadId, { text: "Go on" });

        const told = await textOf();

        expect(told).toContain("Fix the build");
        expect(told).toContain("Now lint it");
    });

    it("is still owed to an agent that got only refused ones since, once nothing but the chat remembers their turns", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await switchTo(threadId, agent(CODEX));
        await settle();
        await getsRefused(await send(threadId, { text: "Delete it all" }));
        await clear("persistentStreams");
        await typed(threadId, { text: "Go on" });

        const told = await textOf();

        expect(told).toContain("Fix the build");
        expect(told).not.toContain("Delete it all");
    });

    it("leaves the agent's saved session to be loaded after one it was refused: it missed nothing", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await getsRefused(await send(threadId));
        await patchNewest(threadId, {
            capabilities: CAN_LOAD_AND_FORK,
            nativeSessionId: "native-1",
            status: "ended",
            stoppedBy: "app_stopped",
        });
        await typed(threadId);

        expect(envelopeOf(await firstCall("acp_start")).input).toMatchObject({ nativeSessionId: "native-1" });
    });

    it("leaves it out of what an agent that comes back is caught up on", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;
        const saved = await newestSession(threadId);

        await answered(sent);
        await patch("acpSessions", saved._id as string, { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1" });
        await switchTo(threadId, agent(CODEX));
        await answered(await typed(threadId, { text: "Codex, look" }));
        await getsRefused(await send(threadId, { text: "Delete it all" }));
        await switchTo(threadId, agent(OFFERS[0]!));

        const divider = await newestDivider(threadId);

        expect(divider).toMatchObject({ mode: "native" });
        expect(divider.catchUp).toContain("Codex, look");
        expect(`${String(divider.catchUp)}${String(divider.handoff)}`).not.toContain("Delete it all");
    });

    it("marks the session of a computer it comes back to by way of a cloud model", async () => {
        const sent = await start();

        await answered(sent);

        const cloud = await switchTo(sent.threadId as string, MODEL);

        expect(cloud).not.toBe(sent.threadId);
        expect(await dividersOf(cloud)).toMatchObject([{ keyPrompted: true }]);

        const back = await switchTo(cloud, agent(CODEX));

        expect(back).not.toBe(cloud);
        await expect(newestSession(back)).resolves.toMatchObject({ keyPrompted: true });
        await expect(asksAlways(back)).resolves.toBe(true);
        expect(envelopeOf(await firstCall("acp_start")).taintedBy).toContain("web");
    });

    it("marks nothing for a chat whose only prompt of a key's was refused, by way of a cloud model too", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await getsRefused(sent);
        await answered(await typed(threadId));

        const cloud = await switchTo(threadId, MODEL);

        const handed = await newestDivider(cloud);

        expect(handed).not.toHaveProperty("keyPrompted");
        expect(handed.handoff).not.toContain("Fix the build");
        await expect(newestSession(await switchTo(cloud, agent(CODEX)))).resolves.not.toHaveProperty("keyPrompted");
    });
});

describe("a later session of a chat a key wrote to", () => {
    const stopped = async (threadId: string, fields: Row = {}): Promise<void> => {
        await patchNewest(threadId, { status: "ended", stoppedBy: "app_stopped", ...fields });
    };

    it.each<[string, Row]>([
        ["is handed the conversation", {}],
        ["loads the agent's saved session", { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1" }],
    ])("asks about every call as before, once the person goes on after the app stopped and it %s", async (_case, saved) => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await stopped(threadId, saved);
        await typed(threadId);

        await expect(rows("acpSessions", { threadId })).resolves.toHaveLength(2);
        await expect(asksAlways(threadId)).resolves.toBe(true);
        expect(envelopeOf(await firstCall("acp_start"))).toMatchObject({ taintedBy: expect.arrayContaining(["web"]), v: 1 });
    });

    it("asks in the one opened for an agent that took the chat over and never started", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await report({ acpOffers: [...OFFERS, CODEX] });
        await answered(sent);
        await switchTo(threadId, agent(CODEX));
        await patchNewest(threadId, { openFailed: true, status: "ended" });
        await typed(threadId);

        await expect(rows("acpSessions", { threadId })).resolves.toHaveLength(3);
        await expect(asksAlways(threadId)).resolves.toBe(true);
    });

    it("is signed as holding a stranger's words by the mark alone, whatever its caller says of the taint", async () => {
        const { threadId } = await start();

        await settle();
        await run(async (ctx) => {
            const device = await ctx.db.devices.findFirst({ where: { _id: deviceId } });

            await openHostSession(
                ctx,
                { device, hostSessionId: "next", key: undefined, keyPrompted: true, offer: OFFERS[0]!, threadId: threadId as never, userId: ownerId },
                Date.now(),
            );
        });

        expect(envelopeOf(await firstCall("acp_start")).taintedBy).toStrictEqual(["web"]);
        await expect(newestSession(threadId as string)).resolves.toMatchObject({ keyPrompted: true, taintedBy: ["web"] });
    });

    it("asks in a fork of the chat too", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await patchNewest(threadId, { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1" });

        const begun = (await internally(remote.beginHostFork, { clientId: "fork-1", threadId, userId: ownerId })) as Row;

        await internally(remote.openHostFork, { ...begun.open, clientId: "fork-1", forkOfThreadId: threadId, threadId: begun.threadId, userId: ownerId });

        await expect(newestSession(begun.threadId as string)).resolves.toMatchObject({ keyPrompted: true });
        await expect(asksAlways(begun.threadId as string)).resolves.toBe(true);
    });

    it.each<[string, Row, string[]]>([
        ["after the app stopped", { stoppedBy: "app_stopped" }, ["acp_start", "acp_send"]],
        ["for one whose agent never opened", { openFailed: true, stoppedBy: undefined }, ["acp_start", "acp_send"]],
        [
            "that loads its saved one, where the message waits",
            { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1", stoppedBy: "app_stopped" },
            ["acp_start"],
        ],
    ])("is opened by a key's own message %s, and signed as the key's", async (_case, fields, kinds) => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);

        const ended = await newestSession(threadId);

        await run(async (ctx) => await patchRow(ctx.db, "acpSessions", ended as never, { status: "ended", ...fields } as never));

        const answer = await send(threadId);

        expect(answer).toMatchObject(kinds.length === 2 ? { threadId } : { refused: "session_starting" });

        for (const kind of ["acp_start", "acp_send"]) {
            const calls = await callsOf(kind);

            expect(calls).toHaveLength(kinds.includes(kind) ? 1 : 0);

            for (const call of calls) {
                expect(envelopeOf(call)).toMatchObject({ origin: { keyName: "CI", kind: "api_key", startsChat: false, switchId: SWITCH }, v: 2 });
                expect(call).toMatchObject({ apiKeyId });
            }
        }
    });
});

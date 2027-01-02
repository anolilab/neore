/**
 * What an API key starts or sends on the person's computer: signed as the key's, marked as nobody's typing, held to the switch and the cap, and refused in every
 * case a start or a send of the person's own is. A refused start leaves nothing behind.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CODEX, GEMINI, OFFERS, REFUSED, SWITCH, WRITE, type Row, state } from "../../test/key-chat-fixtures";
import { signedIn } from "../../test/signed-in";
import { MIN_KEY_START_PROTOCOL } from "../devices/lib/constants";
import { hasNotTypedMarks, notTypedMarksOfMessage } from "../lib/not-typed-text";

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const fixtures = await import("../../test/key-chat-fixtures");

    return fixtures.authHelpersMock(await importOriginal());
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/key-chat-fixtures");

    return fixtures.internalMock(await importOriginal());
});

const { keyChatFixtures } = await import("../../test/key-chat-fixtures");
const {
    agent,
    answered,
    callsOf,
    clear,
    envelopeOf,
    firstCall,
    firstRow,
    getsRefused,
    insertKey,
    insertUser,
    internally,
    messageOf,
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
    typed,
} = await keyChatFixtures();
const devices = await import("../devices/functions");
const { promptOriginOf } = await import("../chat/lib/attached-text");
const { patchRow } = await import("../lib/patch");
const { rerunIdOf, rerunPromptOf } = await import("./lib/stopped-turn");
const { admitHostMcpRequest } = await import("./connected-servers");
const { getHostSession } = await import("./functions");
const { applyHostEvents } = await import("./ingest");
const remote = await import("./remote");
const { clearHostSessionHandler } = await import("./switch");
const { readKeyRun } = await import("./key-runs");
const { onAcpCallEnded } = await import("./lib/calls");
const { ORIGIN_REFUSALS, ORIGINS, refusalText } = await import("./lib/origin");
const { expireHostStream } = await import("./lib/reap");
const { endUnopenedSession } = await import("./calls");
const { queueHostTurn } = await import("./lib/send-turn");
const { rerunOrigin } = await import("./usage-limit-offer");

beforeEach(reset);

afterEach(() => {
    state.harness.close();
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
            expect(envelopeOf(call!)).toMatchObject({ origin: { kind: "api_key", name: "CI", startsChat, switchId: SWITCH }, v: 2 });
            // The origin says it all, and the computer marks the session once the prompt leaves.
            expect(envelopeOf(call!).taintedBy).toStrictEqual([]);
            expect(call).toMatchObject({ origin: { id: state.apiKeyId, kind: "api_key" } });
        }
    });

    it("saves the prompt as nobody's typing, under the key's name, and marks the chat for good", async () => {
        const { messageId, threadId } = await start();
        const [message] = await rows("messages", { _id: messageId });
        const [thread] = await rows("threads", { _id: threadId });
        const [part] = message!.message.content as Row[];

        expect(part!.providerOptions.neore).toMatchObject({ origin: { id: state.apiKeyId, kind: "api_key", name: "CI" }, outsideAgent: true });
        expect(message!.typedText).toBeUndefined();
        expect(thread!.othersWordsAt).toBeTypeOf("number");
    });

    it("is still the key's to begin when its first start was refused and the next message starts the agent", async () => {
        const { threadId } = await start();
        const first = await firstCall("acp_start");

        await run(
            async (ctx) =>
                await onAcpCallEnded(
                    { ...ctx, now: Date.now() } as never,
                    { ...first, claimedAt: 1, status: "claimed" } as never,
                    { error: "key_turns_full", signed: true, status: "failed" } as never,
                    Date.now(),
                ),
        );
        await clear("deviceCalls");
        await send(threadId as string);
        expect(envelopeOf(await firstCall("acp_start"))).toMatchObject({ origin: { startsChat: true } });

        // One whose agent opened once is a chat that is there, also when the start after that one was refused.
        await settle();
        await patchNewest(threadId as string, { status: "ended", stoppedBy: "app_stopped" });
        await send(threadId as string);
        expect(envelopeOf(await firstCall("acp_start"))).toMatchObject({ origin: { startsChat: false } });
        await settle();
        await patchNewest(threadId as string, { openFailed: true, status: "ended" });
        await send(threadId as string);
        expect(envelopeOf(await firstCall("acp_start"))).toMatchObject({ origin: { startsChat: false } });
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

    // Each agent by its own way to name what it runs; the computer judges again by the agent's own name.
    it.each([
        ["/deploy", "claude"],
        ["\u{200B} /deploy it", "claude"],
        ["use $deploy for it", "codex"],
        ["use $deploy for it", "my-codex-acp"],
    ])("refuses one that names a command or a skill before anything is written: %j to %s", async (text, agentKey) => {
        await report({ acpOffers: [...OFFERS, CODEX] });
        await expect(refusedStart({ agentKey, text })).resolves.toBe("HOST_START_NAMES_COMMAND");
        await expect(rows("threads")).resolves.toHaveLength(0);
    });

    it("takes what the agent reads as text", async () => {
        await expect(start({ text: "why is $deploy unset in a/b?" })).resolves.toMatchObject({ threadId: expect.any(String) });
    });

    it.each<[string, () => Promise<Row | void>, string]>([
        ["the switch is off on the computer", async () => await report({ keyStarts: null }), "HOST_START_KEY_STARTS_OFF"],
        [
            "the web switched it off",
            async () => {
                await signedIn(state.harness, state.ownerId).mutation(devices.switchOffKeyStarts as never, { deviceId: state.deviceId } as never);
            },
            "HOST_START_KEY_STARTS_OFF",
        ],
        ["the app is too old", async () => await report({ protocol: MIN_KEY_START_PROTOCOL - 1 }), "HOST_START_OUTDATED"],
        ["the computer is a server", async () => await patch("devices", state.deviceId, { transport: "headless" }), "HOST_START_OUTDATED"],
        ["the computer is offline", async () => await patch("devices", state.deviceId, { lastSeenAt: 1 }), "HOST_START_OFFLINE"],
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
                return { apiKeyId: await insertKey(state.ownerId, { computer_chats: ["read"] }) };
            },
            "HOST_START_KEY_REVOKED",
        ],
        [
            "the key has other scopes",
            async () => {
                return { apiKeyId: await insertKey(state.ownerId, { chat: ["read", "write"] }) };
            },
            "HOST_START_KEY_REVOKED",
        ],
        ["the key has expired", async () => await patch("apikey", state.apiKeyId, { expiresAt: 1 }), "HOST_START_KEY_REVOKED"],
        ["the key is switched off", async () => await patch("apikey", state.apiKeyId, { enabled: false }), "HOST_START_KEY_REVOKED"],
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

            await ctx.db.insert("member", { createdAt: 0, organizationId: organization, role: "owner", userId: state.ownerId });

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
                    userId: state.ownerId,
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
        await signedIn(state.harness, state.ownerId).mutation(devices.switchOffKeyStarts as never, { deviceId: state.deviceId } as never);
        // The same switch-on, reported again: still off.
        await report();
        await expect(refusedStart()).resolves.toBe("HOST_START_KEY_STARTS_OFF");

        await report({ keyStarts: "cd".repeat(16) });
        await expect(start()).resolves.toMatchObject({ threadId: expect.any(String) });
    });
});

describe("a chat that goes without the project's own settings", () => {
    const opens = async (threadId: string, fields: Row = {}): Promise<Row> => {
        const { hostSessionId } = await newestSession(threadId);

        await internally(applyHostEvents, {
            deviceId: state.deviceId,
            events: [{ ...OFFERS[0], kind: "session_open", ...fields }],
            sessionId: hostSessionId,
        } as never);

        return (await signedIn(state.harness, state.ownerId).query(getHostSession as never, { threadId } as never)) as Row;
    };

    it("says so once its computer did, until a clear, and any other says nothing", async () => {
        const { threadId } = (await start()) as { threadId: string };

        await expect(opens(threadId, { withoutProject: true })).resolves.toMatchObject({ withoutProject: true });
        await settle();
        await run(
            async (ctx) =>
                await clearHostSessionHandler({ ...ctx, log: { event: () => {} }, now: Date.now() } as never, {
                    clientId: "c1",
                    threadId: threadId as never,
                    userId: state.ownerId,
                }),
        );
        await expect(opens(threadId)).resolves.not.toHaveProperty("withoutProject");

        const other = (await start()) as { threadId: string };

        await expect(opens(other.threadId)).resolves.not.toHaveProperty("withoutProject");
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

    it("is refused when it names a command or a skill of the chat's agent", async () => {
        const { threadId } = await start();

        await settle();
        await expect(send(threadId, { text: "/deploy" })).resolves.toStrictEqual({ refused: "names_command" });
        await patchNewest(threadId as string, { agentKey: "codex" });
        await expect(send(threadId, { text: "use $deploy" })).resolves.toStrictEqual({ refused: "names_command" });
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

/** The number in the entry of API keys: each kind of origin has one of its own. */
const DESKTOP_KEY_TURNS = /^ {4}api_key: \{\n(?: {8}.*\n)*? {8}maxTurns: (\d+),$/mu;

describe("how many turns of keys one computer has", () => {
    it("is held to the same number the computer holds", () => {
        const desktop = readFileSync(join(import.meta.dirname, "../../../apps/desktop/src/acp/origin-prompts.ts"), "utf8");

        expect(DESKTOP_KEY_TURNS.exec(desktop)?.[1]).toBe(String(ORIGINS.api_key.maxTurns));
    });

    it("refuses one more start and one more message, and takes them again once a turn is over", async () => {
        const { threadId } = await start();

        await settle();

        for (let index = 0; index < ORIGINS.api_key.maxTurns; index += 1) {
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
        (await signedIn(state.harness, state.ownerId).mutation(
            devices.claimDeviceCall as never,
            { callId: call._id, deviceId: state.deviceId } as never,
        )) as Row;

    it.each<[string, () => Promise<void>, "key_revoked" | "key_starts_off"]>([
        ["is deleted", async () => await run(async (ctx) => await ctx.db.delete("apikey", state.apiKeyId)), "key_revoked"],
        ["loses the scope", async () => await patch("apikey", state.apiKeyId, { permissions: JSON.stringify({ chat: ["write"] }) }), "key_revoked"],
        ["finds the switch off", async () => await report({ keyStarts: null }), "key_starts_off"],
    ])("reaches no computer when it %s, and the turn says why", async (_case, happen, refusal) => {
        const { streamId, threadId } = await start();

        await happen();
        await expect(claim(await firstCall("acp_send"))).resolves.toStrictEqual({ claimed: false });

        const [stream] = await rows("persistentStreams", { _id: streamId });

        expect(stream).toMatchObject({ hostState: "ended", status: "error" });
        await expect(messageOf(threadId as string, "assistant")).resolves.toMatchObject({ error: refusalText(refusal, "api_key") });
        // Nothing of the key's reached the agent: the chat is as it was.
        await expect(firstRow("acpSessions")).resolves.not.toHaveProperty("originPrompted");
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

        return (await internally(admitHostMcpRequest, { deviceId: state.deviceId, sessionId: sessions.at(-1)!.hostSessionId } as never)) as Row;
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
            deviceId: state.deviceId,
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

        const pending = (await signedIn(state.harness, state.ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)) as Row[];

        expect(pending).toMatchObject([{ options: [{ optionId: "n" }], tainted: true }]);
        await expect(
            signedIn(state.harness, state.ownerId).mutation(remote.answerHostPermission as never, { optionId: "y", requestId: "q1", threadId } as never),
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
                userId: state.ownerId,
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
            deviceId: state.deviceId,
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
        const origin = { id: state.apiKeyId, kind: "api_key", name: "CI" };

        for (const fields of [{ origin }, { sentAgainFrom: origin }]) {
            await settle();

            const queued = await run(
                async (ctx) =>
                    await queueHostTurn(
                        ctx as never,
                        { origin: undefined, session, text: "x", threadId, typed: true, userId: state.ownerId, ...fields } as never,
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
        expect(promptOriginOf(edited.message as never)).toMatchObject({ kind: "api_key", name: "CI" });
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
                    userId: state.ownerId,
                })) as string,
        );

        await settle();
        // Nothing of the key's reached the agent, so only the text itself can mark the session.
        const [session] = await rows("acpSessions", { threadId });

        await run(async (ctx) => await patchRow(ctx.db, "acpSessions", session as never, { originPrompted: undefined }));
        await typed(threadId, { notTyped: undefined, requestId: rerunIdOf(messageId, reply), text: "Fix the build" });

        const again = await messageOf(threadId, "user", messageId);
        const envelope = envelopeOf(await firstCall("acp_send"));

        expect(promptOriginOf(again.message as never)).toMatchObject({ kind: "api_key", name: "CI" });
        expect(hasNotTypedMarks(notTypedMarksOfMessage(again.message as never))).toBe(true);
        expect(envelope).toMatchObject({ taintedBy: ["web"], v: 1 });
        expect(envelope.origin).toBeUndefined();

        // Only a chat of the person's own is read for it.
        const stranger = await insertUser();

        await expect(run(async (ctx) => await rerunPromptOf(ctx, rerunIdOf(messageId, reply), stranger))).resolves.toBeNull();

        // A cloud model that runs it again asks for the name alone.
        const nameFor = async (requestId: string, userId: string): Promise<unknown> =>
            await run(async (ctx) => await ctx.runQuery(rerunOrigin, { requestId, userId }));

        await expect(nameFor(rerunIdOf(messageId, reply), state.ownerId)).resolves.toMatchObject({ kind: "api_key", name: "CI" });
        await expect(nameFor(rerunIdOf(messageId, reply), stranger)).resolves.toBeNull();
        await expect(nameFor("another", state.ownerId)).resolves.toBeNull();
    });
});

describe("going on with what nobody typed", () => {
    const CONTINUE = "Continue where you left off.";
    const LEFT = [
        { kind: "turn_start", text: "x" },
        { kind: "text", text: "On it." },
        { error: "It left its mode.", kind: "turn_end", reason: "failed", stop: "agent_mode_left" },
    ];

    /** What the newest prompt was signed with. */
    const signed = async (): Promise<Row> => {
        const calls = await callsOf("acp_send");

        return envelopeOf(calls.at(-1) as Row).input as Row;
    };
    const goOn = async (threadId: string, fields?: Row): Promise<Row> => await typed(threadId, { text: CONTINUE, ...(fields ?? { own: true }) });
    /** A chat whose agent was stopped while it worked on what a key sent. */
    const stopped = async (): Promise<Row> => {
        const sent = await start();

        await post(sent, LEFT);
        await settle();

        return sent;
    };

    it.each([
        ["an API key's", "api_key"],
        ["a run's nobody was there for", "unattended"],
    ])("is signed as held to asking, beside its standing: %s", async (_name, kind) => {
        const { messageId, threadId } = await stopped();
        const { message } = await messageOf(threadId, "user");

        message.content[0].providerOptions.neore.origin.kind = kind;
        await patch("messages", messageId, { message });
        await goOn(threadId);

        expect(await signed()).toMatchObject({ holdToAsking: true, keepStanding: true, text: CONTINUE });
        // The person sent it, so it has no origin: an app that does not know the word takes the prompt as before.
        expect(envelopeOf(await firstCall("acp_send"))).toMatchObject({ v: 1 });
    });

    it.each([
        ["no client that says whose it is", {}],
        ["an admin acting as the person", { impersonated: true, notTyped: { impersonated: true }, own: true }],
        ["the words typed by hand", { typed: true }],
    ])("is so with %s", async (_name, fields) => {
        const { threadId } = await stopped();

        await goOn(threadId, fields);

        expect(await signed()).toMatchObject({ holdToAsking: true });
    });

    it("is so for a text the app wrote", async () => {
        const { threadId } = await stopped();
        const session = await firstRow("acpSessions", { threadId });

        await run(
            async (ctx) =>
                await queueHostTurn(
                    ctx,
                    { appWritten: true, origin: undefined, session, taintedBy: ["web"], text: CONTINUE, threadId, userId: state.ownerId } as never,
                    Date.now(),
                ),
        );

        expect(await signed()).toMatchObject({ asWritten: true, holdToAsking: true });
    });

    it("stays so each time the person goes on, also when the computer kept the prompt", async () => {
        const { threadId } = await stopped();

        await post(await goOn(threadId), LEFT);
        await settle();
        await post(await goOn(threadId), REFUSED);
        await settle();
        await goOn(threadId);

        expect(await signed()).toMatchObject({ holdToAsking: true });
    });

    it("stays so when what the person wrote meanwhile never reached the agent, and ends with what did", async () => {
        const { threadId } = await stopped();

        await post(await typed(threadId), [
            { kind: "turn_start", text: "Now lint it" },
            { error: "The project changed.", kind: "turn_end", reason: "failed", stop: "not_sent" },
        ]);
        await settle();
        await goOn(threadId);
        expect(await signed()).toMatchObject({ holdToAsking: true });

        // A note of the app's went into the turn first, which reads as a word of the agent's.
        await settle();
        await post(await typed(threadId), [
            { kind: "turn_start", text: "Now lint it" },
            { kind: "text", text: "This session uses your own keys." },
            { error: "The project changed.", kind: "turn_end", reason: "failed", stop: "not_sent" },
        ]);
        await settle();
        await goOn(threadId);
        expect(await signed()).toMatchObject({ holdToAsking: true });

        await settle();
        await answered(await typed(threadId));
        await goOn(threadId);
        expect(await signed()).not.toHaveProperty("holdToAsking");
    });

    it.each([
        ["the person had the agent make room", { text: "/compact" }],
        ["a hook of the computer's sent something", { notTyped: { draft: "computer" }, text: "Run the linter" }],
    ])("stays so when only %s", async (_name, fields) => {
        const { threadId } = await stopped();

        await answered(await typed(threadId, fields));

        const { streamId } = await goOn(threadId);
        const [turn] = await rows("persistentStreams", { _id: streamId });

        expect(await signed()).toMatchObject({ holdToAsking: true });
        // Nor do the tools that change something take it for the person's own words.
        expect(turn).not.toHaveProperty("hostOwnWords");
    });

    it("is not held for a key's prompt that no agent got", async () => {
        const { threadId } = await start();

        await clear("deviceCalls");
        await settle();
        await answered(await typed(threadId));
        await getsRefused(await send(threadId));
        await goOn(threadId);

        expect(await signed()).not.toHaveProperty("holdToAsking");
    });

    it("is held for one that may have reached it, when the computer was cut off", async () => {
        const sent = await start();

        await post(sent, [
            { kind: "turn_start", text: "x" },
            { kind: "turn_end", reason: "interrupted" },
        ]);
        await settle();
        await goOn(sent.threadId);

        expect(await signed()).toMatchObject({ holdToAsking: true });
    });

    it("is held with another agent that takes the chat over, and not after a clear", async () => {
        await report({ acpOffers: [...OFFERS, GEMINI] });

        const { threadId } = await stopped();
        const other = await switchTo(threadId, agent(GEMINI));

        await patchNewest(other, { status: "idle" });
        await clear("deviceCalls");
        await goOn(other);
        expect(await signed()).toMatchObject({ asWritten: true, holdToAsking: true });

        await settle();
        await run(
            async (ctx) =>
                await clearHostSessionHandler(
                    { ...ctx, log: { event: () => {} } } as never,
                    { clientId: "clear", threadId: other as never, userId: state.ownerId } as never,
                ),
        );
        await patchNewest(other, { status: "idle" });
        await clear("deviceCalls");
        await goOn(other);
        expect(await signed()).not.toHaveProperty("holdToAsking");
    });

    it("is held when the person went back to an earlier prompt: the agent remembers what came after it", async () => {
        const { threadId } = await start();

        await settle();

        const own = await typed(threadId);

        await answered(own);
        await post(await send(threadId), LEFT);
        await settle();
        await goOn(threadId, { fromMessageId: own.messageId, own: true });

        expect(await signed()).toMatchObject({ holdToAsking: true });
    });

    it("is held when it is sent in the place of a prompt that came after the key's, whatever the agent did since", async () => {
        const { threadId } = await stopped();
        const refused = await goOn(threadId);

        await post(refused, REFUSED);
        await settle();

        const own = await typed(threadId);

        await answered(own);

        for (const fromMessageId of [refused.messageId, own.messageId]) {
            await goOn(threadId, { fromMessageId, own: true });
            expect(await signed()).toMatchObject({ holdToAsking: true });
            await settle();
            await answered(await typed(threadId));
        }
    });

    it("is not held for the size of the person's own work in a chat a key once wrote to", async () => {
        const { threadId } = await stopped();

        for (let turn = 0; turn < 4; turn += 1) {
            await answered(await typed(threadId));
        }

        const messages = await rows("messages", { threadId });
        const replies = messages.filter((row) => row.message?.role === "assistant");

        for (const { _id, message } of replies) {
            await patch("messages", _id as string, { message: { ...message, content: "x".repeat(1_500_000) } });
        }

        await goOn(threadId);
        expect(await signed()).not.toHaveProperty("holdToAsking");
    });

    it("holds the prompt itself when the person runs it again after a usage limit, sends it again or edits it", async () => {
        const { messageId, threadId } = await stopped();
        const reply = await messageOf(threadId, "assistant");

        await typed(threadId, { requestId: rerunIdOf(messageId, reply._id as string), text: "Fix the build" });
        expect(await signed()).toMatchObject({ asWritten: true, holdToAsking: true });

        for (const text of ["Fix the build", "Fix the build, and lint it"]) {
            await settle();
            await typed(threadId, { fromMessageId: messageId, text });
            expect(await signed()).toMatchObject({ asWritten: true, holdToAsking: true });
        }
    });

    it("is never said of a key's own prompt, which is held by its origin, nor of anything else the person writes", async () => {
        const { threadId } = await start({ text: CONTINUE });

        expect(await signed()).not.toHaveProperty("holdToAsking");
        await settle();
        await typed(threadId);
        expect(await signed()).not.toHaveProperty("holdToAsking");
    });

    it("tells in the chat why the agent did not go on, and leaves the chat marked as it was", async () => {
        const { threadId } = await stopped();
        const sent = await goOn(threadId);

        await post(sent, [
            { kind: "turn_start", text: CONTINUE },
            { askingMode: "Manual", error: "It does not go on.", kind: "turn_end", reason: "failed", stop: "agent_mode" },
        ]);

        const [ended] = await rows("persistentStreams", { _id: sent.streamId });
        const messages = await rows("messages", { threadId });

        expect(ended).toMatchObject({ hostState: "ended", status: "error" });
        expect(messages.some(({ error }) => String(error).includes("It does not go on."))).toBe(true);
        await expect(firstRow("acpSessions", { threadId })).resolves.toMatchObject({ originPrompted: true, status: "idle" });
    });
});

describe("a prompt the computer did not hand over", () => {
    const sessionOf = async (threadId: string): Promise<Row> => await firstRow("acpSessions", { threadId });

    it("keeps the reason on the turn, and the computer's words in the chat", async () => {
        const sent = await start();

        await post(sent, REFUSED);

        const [ended] = await rows("persistentStreams", { _id: sent.streamId });
        const reply = await messageOf(sent.threadId, "assistant");

        expect(ended).toMatchObject({ status: "error" });
        expect(reply.error).toContain("does not ask you first");
    });

    it("says why when no agent was started for it, in a project that changed since the person trusted it", async () => {
        const { streamId, threadId } = await start();
        const { hostSessionId } = await sessionOf(threadId as string);

        await internally(applyHostEvents, {
            deviceId: state.deviceId,
            events: [{ code: "project_untrusted", kind: "start_failed" }],
            firstSeq: 0,
            sessionId: hostSessionId,
        } as never);

        const [ended] = await rows("persistentStreams", { _id: streamId });

        expect(ended).toMatchObject({ status: "error" });
        await expect(messageOf(threadId as string, "assistant")).resolves.toMatchObject({
            error: expect.stringContaining("has not trusted on the computer as they are now"),
        });
        await expect(sessionOf(threadId as string)).resolves.not.toHaveProperty("originPrompted");
    });

    it("leaves the session unmarked, in one post or in two, until one reaches the agent", async () => {
        const first = await start();
        const { threadId } = first;

        await expect(sessionOf(threadId)).resolves.toMatchObject({ originPrompted: true });
        await post(first, REFUSED);
        await expect(sessionOf(threadId)).resolves.not.toHaveProperty("originPrompted");

        await settle();

        const second = await send(threadId);

        await expect(sessionOf(threadId)).resolves.toMatchObject({ originPrompted: true });
        await post(second, [
            { kind: "turn_start", text: "And the tests" },
            { kind: "text", text: "Done." },
            { kind: "turn_end", reason: "finished" },
        ]);
        await settle();
        // The agent holds the second: a third that is refused takes nothing back.
        await post(await send(threadId), REFUSED);
        await expect(sessionOf(threadId)).resolves.toMatchObject({ originPrompted: true });
    });

    it("keeps the mark when the agent had it, and was stopped for leaving its mode", async () => {
        const sent = await start();

        await post(sent, [
            { kind: "turn_start", text: "Fix the build" },
            { kind: "text", text: "On it." },
            { error: "It left its mode.", kind: "turn_end", reason: "failed", stop: "agent_mode_left" },
        ]);

        const [ended] = await rows("persistentStreams", { _id: sent.streamId });

        expect(ended).toMatchObject({ status: "error" });
        await expect(sessionOf(sent.threadId)).resolves.toMatchObject({ originPrompted: true });
    });

    it("keeps the mark when the computer posts that the agent had it before the app stopped", async () => {
        const posted = await start();

        await post(posted, [
            { kind: "turn_start", text: "Fix the build" },
            { error: "It was sent already.", kind: "turn_end", reason: "failed", stop: "already_sent" },
        ]);
        await expect(sessionOf(posted.threadId)).resolves.toMatchObject({ originPrompted: true });
    });

    it("keeps it too when that is the computer's answer to the call, which says of every other word that the agent had nothing", async () => {
        const { threadId } = await start();
        const call = await firstCall("acp_send");

        await run(
            async (ctx) =>
                await onAcpCallEnded(
                    { ...ctx, now: Date.now() } as never,
                    call as never,
                    { error: "already_sent", signed: true, status: "failed" } as never,
                    Date.now(),
                ),
        );
        await expect(sessionOf(threadId)).resolves.toMatchObject({ originPrompted: true });
        await expect(messageOf(threadId, "assistant")).resolves.toMatchObject({ error: expect.stringContaining("was not sent a second time") });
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

        await signedIn(state.harness, state.ownerId).mutation(devices.claimDeviceCall as never, { callId, claimId: "w2", deviceId: state.deviceId } as never);
    };
    const stop = async (threadId: string, fields: Row = {}): Promise<void> => {
        await signedIn(state.harness, state.ownerId).mutation(remote.cancelHostTurn as never, { threadId, ...fields } as never);
    };
    const close = async (threadId: string): Promise<void> => {
        const { hostSessionId } = await newestSession(threadId);

        await internally(applyHostEvents, { close: true, deviceId: state.deviceId, events: [], sessionId: hostSessionId } as never);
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

        await internally(endUnopenedSession, { deviceId: state.deviceId, hostSessionId } as never);
    };
    const opened = async (threadId: string): Promise<void> => await patchNewest(threadId, { status: "busy" });
    const codeOf = async ({ streamId, threadId }: Row): Promise<unknown> => {
        const told = (await run(async (ctx) => await ctx.runQuery(readKeyRun, { streamId, threadId, userId: state.ownerId }))) as Row;

        return told.error?.code ?? (told.status === "stopped" ? undefined : told.status);
    };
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
                await expect(newestSession(sent.threadId as string)).resolves.toMatchObject({ originPrompted: true });
                await post(sent, [
                    { kind: "turn_start", text: "x" },
                    { kind: "turn_end", reason: "cancelled", stop: "not_sent" },
                ]);
            },
        ],
        [
            "a Stop ended a turn that the computer then refused, which says so after it",
            async (sent) => {
                await opened(sent.threadId as string);
                await claimed("acp_send");
                await stop(sent.threadId as string);
                await post(sent, REFUSED);
            },
        ],
    ])("is known not to be so when %s: the session is as it was", async (_case, happen) => {
        const sent = await start();

        await happen(sent);

        await expect(newestSession(sent.threadId as string)).resolves.not.toHaveProperty("originPrompted");
        await expect(messageOf(sent.threadId as string, "user")).resolves.toMatchObject({ providerMetadata: { neore: { unreceived: true } } });
        // A caller is told so too, but of a run that was stopped, which has no error.
        await expect(codeOf(sent)).resolves.toBeOneOf([undefined, "key_starts_off", "not_sent"]);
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
                await run(async (ctx) => await ctx.db.delete("apikey", state.apiKeyId));
                await claim("acp_send");
            },
        ],
        [
            "the start was claimed, lapsed, and is refused on the second look, with the message claimed too",
            async () => {
                await claimed("acp_send");
                await lapsed("acp_start");
                await run(async (ctx) => await ctx.db.delete("apikey", state.apiKeyId));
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

        await expect(newestSession(sent.threadId as string)).resolves.toMatchObject({ originPrompted: true });
        await expect(codeOf(sent)).resolves.toBeOneOf([undefined, "failed"]);

        const stream = await firstRow("persistentStreams", { _id: sent.streamId });

        expect(stream).toMatchObject({ hostState: "ended" });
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

        await expect(newestSession(threadId)).resolves.toMatchObject({ originPrompted: true });
    });

    it("is said of every refusal in one table", () => {
        expect(Object.entries(ORIGIN_REFUSALS).flatMap(([word, { reachedAgent }]) => (reachedAgent ? [word] : []))).toStrictEqual([
            "agent_mode_left",
            "already_sent",
            "unattended_unanswered",
        ]);
    });
});

/** The person's message went, or waits for the session it opened. */
const TAKEN = /^(?:sent|session_starting)$/u;

describe("Codex and what an API key sent", () => {
    const NAMED = { agentKey: "mine", agentLabel: "Codex", folderId: "f1", folderLabel: "neore" };

    beforeEach(async () => {
        await report({ acpOffers: [...OFFERS, CODEX, NAMED, GEMINI] });
    });

    const callsFor = async (): Promise<number> => {
        const [starts, sends] = await Promise.all([callsOf("acp_start"), callsOf("acp_send")]);

        return starts.length + sends.length;
    };
    /** A chat a key wrote in, whose agent answered, and which now is `agentKey`'s as one from before this was refused would be. */
    const keyChat = async (fields: Row = {}): Promise<string> => {
        const sent = await start();

        await answered(sent);
        await patchNewest(sent.threadId as string, { agentKey: "codex", agentLabel: "Codex", status: "idle", ...fields });
        await clear("deviceCalls");

        return sent.threadId as string;
    };

    it.each([
        ["codex", CODEX.agentKey],
        ["one registered as something else and called Codex", NAMED.agentKey],
    ])("starts no chat with %s, and leaves nothing behind", async (_name, agentKey) => {
        await expect(refusedStart({ agentKey })).resolves.toBe("HOST_START_KEY_CODEX_REFUSED");

        await expect(rows("threads")).resolves.toHaveLength(0);
        await expect(rows("acpSessions")).resolves.toHaveLength(0);
        await expect(callsFor()).resolves.toBe(0);
    });

    it.each<[string, Row]>([
        ["runs", {}],
        ["stopped with the app", { status: "ended", stoppedBy: "app_stopped" }],
        ["never opened", { openFailed: true, status: "ended" }],
    ])("takes no message into a chat whose agent %s, and starts none for it", async (_name, fields) => {
        const threadId = await keyChat(fields);

        await expect(send(threadId)).resolves.toStrictEqual({ refused: "key_codex_refused" });

        await expect(rows("acpSessions")).resolves.toHaveLength(1);
        await expect(callsFor()).resolves.toBe(0);
    });

    it("keeps the person from going on with the key's work, and takes their own words", async () => {
        const threadId = await keyChat();

        await expect(typed(threadId, { own: true, text: "Continue where you left off." })).resolves.toMatchObject({ outcome: "key_codex_refused" });
        await expect(callsFor()).resolves.toBe(0);

        const own = await typed(threadId);

        expect(own).toMatchObject({ outcome: "sent" });
        await answered(own);
        await expect(typed(threadId, { own: true, text: "Continue where you left off." })).resolves.toMatchObject({ outcome: "sent" });
    });

    it("keeps the person from sending the key's prompt again, changed or not", async () => {
        const threadId = await keyChat();
        const prompt = await messageOf(threadId, "user");

        await expect(typed(threadId, { fromMessageId: prompt._id, text: "Fix the build" })).resolves.toMatchObject({ outcome: "key_codex_refused" });
        await expect(typed(threadId, { fromMessageId: prompt._id, text: "Fix it" })).resolves.toMatchObject({ outcome: "key_codex_refused" });
        await expect(callsFor()).resolves.toBe(0);
    });

    it.each<[string, (messageId: string) => Row]>([
        [
            "sends it again",
            (messageId) => {
                return { fromMessageId: messageId, text: "Fix the build" };
            },
        ],
        [
            "edits it",
            (messageId) => {
                return { fromMessageId: messageId, text: "Fix it" };
            },
        ],
        [
            "goes on with it",
            () => {
                return { own: true, text: "Continue where you left off." };
            },
        ],
    ])("tells the computer that the words are a key's where the person %s to an agent whose name says nothing", async (_how, message) => {
        const threadId = await keyChat({ agentKey: "mine", agentLabel: "Helper" });
        const { _id } = await messageOf(threadId, "user");

        await expect(typed(threadId, message(_id as string))).resolves.toMatchObject({ outcome: "sent" });

        const [call] = await callsOf("acp_send");

        expect(envelopeOf(call!).input).toMatchObject({ keyWords: true });
    });

    it("lets the person go on with what a run began, as before", async () => {
        const threadId = await keyChat();
        const { _id, message } = await messageOf(threadId, "user");
        const [part] = message.content as Row[];
        const neore = part!.providerOptions.neore as Row;

        await patch("messages", _id as string, {
            message: { ...message, content: [{ ...part, providerOptions: { neore: { ...neore, origin: { ...neore.origin, kind: "unattended" } } } }] },
        });

        await expect(typed(threadId, { own: true, text: "Continue where you left off." })).resolves.toMatchObject({ outcome: "sent" });
    });

    it("is not handed a conversation that holds a key's prompt, while another agent is", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);

        await expect(switchTo(threadId, agent(CODEX))).rejects.toMatchObject({ data: { code: "AGENT_SWITCH_KEY_CODEX" } });
        await expect(rows("acpSessions")).resolves.toHaveLength(1);
        await expect(switchTo(threadId, agent(GEMINI))).resolves.toBeDefined();
    });

    it("is handed one whose only prompt of a key's no agent took", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await getsRefused(sent);
        await answered(await typed(threadId));
        await switchTo(threadId, agent(CODEX));

        await expect(newestSession(threadId)).resolves.toMatchObject({ agentKey: "codex" });
    });

    it("goes on in a chat of its own from before, for the person's words, when its session is opened again", async () => {
        const threadId = await keyChat({ status: "ended", stoppedBy: "app_stopped" });

        await expect(typed(threadId)).resolves.toMatchObject({ outcome: expect.stringMatching(TAKEN) });
        await expect(rows("acpSessions")).resolves.toHaveLength(2);
    });
});

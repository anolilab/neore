/** What becomes of a key's prompts when a chat goes on elsewhere: with another agent, a cloud model, a new session or a fork. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CAN_LOAD_AND_FORK, GEMINI, MODEL, OFFERS, SWITCH, type Row, state } from "../../test/key-chat-fixtures";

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
    asksAlways,
    callsOf,
    clear,
    dividersOf,
    envelopeOf,
    firstCall,
    getsRefused,
    internally,
    messageOf,
    newestDivider,
    newestSession,
    patch,
    patchNewest,
    post,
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
} = await keyChatFixtures();
const { patchRow } = await import("../lib/patch");
const remote = await import("./remote");
const { openHostSession } = await import("./lib/start-session");
const { onAcpCallEnded } = await import("./lib/calls");
const { applyHostEvents } = await import("./ingest");
const { clearHostSessionHandler } = await import("./switch");

beforeEach(reset);

afterEach(() => {
    state.harness.close();
});

describe("a conversation that holds a key's prompts, handed to another agent", () => {
    beforeEach(async () => {
        await report({ acpOffers: [...OFFERS, GEMINI] });
    });

    it("takes none that no agent ever took, not even back to the agent that was refused it", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await getsRefused(sent);
        await answered(await typed(threadId));

        for (const target of [GEMINI, OFFERS[0]!]) {
            await switchTo(threadId, agent(target));
            await expect(newestSession(threadId)).resolves.not.toHaveProperty("originPrompted");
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
        await switchTo(threadId, agent(GEMINI));

        await expect(newestSession(threadId)).resolves.toMatchObject({ agentKey: "gemini", originPrompted: true });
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
        await switchTo(threadId, agent(GEMINI));
        await settle();
        await getsRefused(await send(threadId, { text: "Delete it all" }));
        await clear("persistentStreams");
        await typed(threadId, { text: "Go on" });

        const told = await textOf();

        expect(told).toContain("Fix the build");
        expect(told).not.toContain("Delete it all");
    });

    it("holds a Continue to the mode in which the agent asks when it comes back to its own session, whatever another did meanwhile", async () => {
        const CONTINUE = { own: true, text: "Continue where you left off." };
        const LOADED = { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1", status: "idle" };
        const isHeld = async (threadId: string): Promise<boolean> => {
            await settle();

            const before = await callsOf("acp_send");
            const sent = await typed(threadId, CONTINUE);
            const calls = await callsOf("acp_send");

            expect(sent.outcome).toBe("sent");
            expect(calls).toHaveLength(before.length + 1);

            return envelopeOf(calls.at(-1) as Row).input.holdToAsking === true;
        };
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await patchNewest(threadId, LOADED);

        // Another agent takes the chat over, which was handed the key's words, and works on what the person wrote.
        await switchTo(threadId, agent(GEMINI));
        await expect(isHeld(threadId)).resolves.toBe(true);
        await settle();
        await answered(await typed(threadId));
        await expect(isHeld(threadId)).resolves.toBe(false);

        // The first one's own session still ends with the key's prompt.
        await settle();
        await switchTo(threadId, agent(OFFERS[0]!));
        await patchNewest(threadId, LOADED);
        await expect(newestDivider(threadId)).resolves.toMatchObject({ mode: "native" });
        await expect(isHeld(threadId)).resolves.toBe(true);

        // Until the person gives it work of their own.
        await settle();
        await answered(await typed(threadId));
        await expect(isHeld(threadId)).resolves.toBe(false);
    });

    it("holds it also when a clear stands on another branch than the one it came back on", async () => {
        const LOADED = { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1", status: "idle" };
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await patchNewest(threadId, LOADED);
        await switchTo(threadId, agent(GEMINI));
        await settle();

        const first = await typed(threadId);

        await answered(first);
        await answered(await typed(threadId, { fromMessageId: first.messageId, text: "Now lint it well" }));
        await run(
            async (ctx) =>
                await clearHostSessionHandler(
                    { ...ctx, log: { event: () => {} } } as never,
                    { clientId: "clear", threadId: threadId as never, userId: state.ownerId } as never,
                ),
        );
        await settle();
        await patch("threads", threadId, { activeLeafMessageId: first.messageId });
        await switchTo(threadId, agent(OFFERS[0]!));
        await expect(newestSession(threadId)).resolves.toMatchObject({ nativeSessionId: "native-1" });
        await patchNewest(threadId, LOADED);
        await settle();
        await typed(threadId, { own: true, text: "Continue where you left off." });

        expect(envelopeOf(await firstCall("acp_send")).input).toMatchObject({ holdToAsking: true });
    });

    it.each<[string, (threadId: string) => Promise<unknown>]>([
        ["Continue", async (threadId) => await answered(await typed(threadId, { own: true, text: "Continue where you left off." }))],
        ["a command that begins no work", async (threadId) => await answered(await typed(threadId, { text: "/compact" }))],
        [
            "a hook's prompt on the computer",
            async (threadId) => {
                const { hostSessionId } = await newestSession(threadId);

                await internally(applyHostEvents, {
                    carriesHandoff: true,
                    deviceId: state.deviceId,
                    events: [
                        { kind: "turn_start", text: "Run the linter" },
                        { kind: "text", text: "Done." },
                        { kind: "turn_end", reason: "finished" },
                    ],
                    firstSeq: 0,
                    sessionId: hostSessionId,
                    threadId,
                    turnId: "hook-1",
                } as never);
                await settle();
            },
        ],
    ])("holds it for what the agent was handed with %s, whichever version of the chat the person went back to since", async (_name, sendFirst) => {
        const CONTINUE = { own: true, text: "Continue where you left off." };
        const { threadId } = await start();

        // The first prompt is the person's own, and has two versions. The key's stands under the second.
        await settle();

        const first = await typed(threadId);

        await answered(first);
        await answered(await typed(threadId, { fromMessageId: first.messageId, text: "Now lint it well" }));
        await answered(await send(threadId));
        await switchTo(threadId, agent(GEMINI));
        await settle();
        await sendFirst(threadId);
        await patch("threads", threadId, { activeLeafMessageId: first.messageId });
        await typed(threadId, CONTINUE);
        expect(envelopeOf(await firstCall("acp_send")).input).toMatchObject({ holdToAsking: true });

        await settle();
        await answered(await typed(threadId));
        await typed(threadId, CONTINUE);
        expect(envelopeOf(await firstCall("acp_send")).input).not.toHaveProperty("holdToAsking");
    });

    it("is not held by a command alone where another agent works on the person's own words", async () => {
        const CONTINUE = { own: true, text: "Continue where you left off." };
        const LOADED = { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1", status: "idle" };
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await patchNewest(threadId, LOADED);
        await switchTo(threadId, agent(GEMINI));
        await settle();
        await answered(await typed(threadId));
        await switchTo(threadId, agent(OFFERS[0]!));
        await patchNewest(threadId, LOADED);
        await settle();
        await answered(await typed(threadId, { text: "/compact" }));

        await switchTo(threadId, agent(GEMINI));
        await settle();
        await typed(threadId, CONTINUE);

        expect(envelopeOf(await firstCall("acp_send")).input).not.toHaveProperty("holdToAsking");
    });

    it("is not held for a command sent on the key's version of a chat, once the person went back to their own", async () => {
        const { threadId } = await start();

        await settle();

        const first = await typed(threadId);

        await answered(first);
        await answered(await typed(threadId, { fromMessageId: first.messageId, text: "Now lint it well" }));
        await answered(await send(threadId));
        await patch("threads", threadId, { activeLeafMessageId: first.messageId });
        await answered(await typed(threadId, { text: "/status" }));
        await switchTo(threadId, agent(GEMINI));
        await settle();
        await typed(threadId, { own: true, text: "Continue where you left off." });

        await expect(textOf()).resolves.not.toContain("And the tests");
        expect(envelopeOf(await firstCall("acp_send")).input).not.toHaveProperty("holdToAsking");
    });

    it("holds it for a key's prompt the person sent again and the computer refused, once a handoff takes that to another agent", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await answered(await typed(threadId));

        const again = await send(threadId, { text: "Delete it all" });

        await getsRefused(again);
        await getsRefused(await typed(threadId, { fromMessageId: again.messageId, text: "Delete it all" }));
        await switchTo(threadId, agent(GEMINI));
        await settle();
        await typed(threadId, { own: true, text: "Continue where you left off." });

        await expect(textOf()).resolves.toContain("Delete it all");
        expect(envelopeOf(await firstCall("acp_send")).input).toMatchObject({ holdToAsking: true });
    });

    it("holds it after a handoff that went to a session opened in the place of one that never opened", async () => {
        const CONTINUE = { own: true, text: "Continue where you left off." };
        const { threadId } = await start();

        await settle();

        const first = await typed(threadId);

        await answered(first);
        await answered(await typed(threadId, { fromMessageId: first.messageId, text: "Now lint it well" }));
        await answered(await send(threadId));
        await switchTo(threadId, agent(GEMINI));
        await clear("deviceCalls");
        await patchNewest(threadId, { openFailed: true, status: "ended" });
        await answered(await typed(threadId, CONTINUE));
        await patch("threads", threadId, { activeLeafMessageId: first.messageId });
        await typed(threadId, CONTINUE);

        expect(envelopeOf(await firstCall("acp_send")).input).toMatchObject({ holdToAsking: true });
    });

    it("has a fork held where nothing says what the session it came from worked on last, until the person wrote in it", async () => {
        const { threadId } = await start();

        await settle();
        await patchNewest(threadId, { restored: true });
        const prompt = await messageOf(threadId, "user");

        await patch("messages", prompt._id as string, { message: { content: [{ text: "Look around", type: "text" }], role: "user" } });

        // The copied prompts are older than the fork's session.
        const session = await newestSession(threadId);
        const { _creationTime, _id, ...copy } = session;

        await run(async (ctx) => {
            await ctx.db.delete("acpSessions", _id);
            await ctx.db.insert("acpSessions", { ...copy, nativeSessionId: "forked" });
        });
        await typed(threadId, { own: true, text: "Continue where you left off." });
        expect(envelopeOf(await firstCall("acp_send")).input).toMatchObject({ holdToAsking: true });

        await settle();
        await answered(await typed(threadId));
        await typed(threadId, { own: true, text: "Continue where you left off." });
        expect(envelopeOf(await firstCall("acp_send")).input).not.toHaveProperty("holdToAsking");
    });

    it("is still owed to an agent that was not given a Continue, also when a note of the app's stood in its turn", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await switchTo(threadId, agent(GEMINI));
        await settle();
        await post(await typed(threadId, { own: true, text: "Continue where you left off." }), [
            { kind: "turn_start", text: "x" },
            { kind: "text", text: "This session uses your own keys." },
            { error: "It does not ask.", kind: "turn_end", reason: "failed", stop: "agent_mode" },
        ]);
        await settle();
        await typed(threadId, { own: true, text: "Continue where you left off." });

        await expect(textOf()).resolves.toContain("Fix the build");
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

    it("is still owed after more refused ones than are read", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await switchTo(threadId, agent(GEMINI));
        await settle();

        for (let index = 0; index < 22; index += 1) {
            await clear("rateLimits");
            await getsRefused(await send(threadId, { text: "Delete it all" }));
        }

        await clear("rateLimits");
        await typed(threadId, { text: "Go on" });
        await expect(textOf()).resolves.toContain("Fix the build");
    });

    describe("in a chat of the person's whose agent stopped with a saved session", () => {
        /** The chat, stopped by the app; `ended` ends its last turn. */
        const stoppedChat = async (ends: Row[]): Promise<string> => {
            const sent = await start();
            const threadId = sent.threadId as string;

            await answered(sent);
            await post(await typed(threadId), ends);
            await settle();
            await patchNewest(threadId, { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1", status: "ended", stoppedBy: "app_stopped" });

            return threadId;
        };

        it.each([
            ["loaded", { nativeSessionId: "native-1", reattach: { loaded: true } }],
            ["could not be loaded", { nativeSessionId: "native-2", reattach: { loaded: false } }],
        ])("holds no Continue of the person's own work to a mode once that session was %s", async (_name, opened) => {
            const CONTINUE = { own: true, text: "Continue where you left off." };
            const threadId = await stoppedChat([
                { kind: "turn_start", text: "x" },
                { kind: "text", text: "On it." },
                { kind: "turn_end", reason: "interrupted" },
            ]);

            // A long chat: more rows than are read for one answer.
            await run(async (ctx) => {
                for (let step = 0; step < 220; step += 1) {
                    await ctx.db.insert("messages", {
                        message: { content: "More.", role: "assistant" },
                        order: 0,
                        status: "success",
                        stepOrder: 10 + step,
                        text: "More.",
                        threadId,
                        tool: false,
                        userId: state.ownerId,
                    });
                }
            });
            await expect(typed(threadId, CONTINUE)).resolves.toMatchObject({ outcome: "session_starting" });

            const { hostSessionId } = await newestSession(threadId);

            await internally(applyHostEvents, {
                deviceId: state.deviceId,
                events: [{ ...OFFERS[0], kind: "session_open", ...opened }],
                sessionId: hostSessionId,
            } as never);
            await clear("deviceCalls");
            await expect(typed(threadId, CONTINUE)).resolves.toMatchObject({ outcome: "sent" });

            await expect(newestSession(threadId)).resolves.toMatchObject({ originPrompted: true });
            expect(envelopeOf(await firstCall("acp_send")).input).not.toHaveProperty("holdToAsking");
        });

        const DONE = [
            { kind: "turn_start", text: "x" },
            { kind: "text", text: "Done." },
            { kind: "turn_end", reason: "finished" },
        ];

        it.each([
            [
                "the computer refuses the key's start",
                async () => {
                    const call = await firstCall("acp_start");

                    await run(
                        async (ctx) =>
                            await onAcpCallEnded(
                                { ...ctx, now: Date.now() } as never,
                                { ...call, claimedAt: 1, status: "claimed" } as never,
                                { error: "key_turns_full", signed: true, status: "failed" } as never,
                                Date.now(),
                            ),
                    );
                },
            ],
            [
                "the key's start is called off on the computer",
                async (threadId: string) => {
                    const { hostSessionId } = await newestSession(threadId);

                    await internally(applyHostEvents, { close: true, deviceId: state.deviceId, events: [], sessionId: hostSessionId } as never);
                },
            ],
            [
                "the computer took the key's start once and refuses it on a second look",
                async () => {
                    const call = await firstCall("acp_start");

                    await run(
                        async (ctx) =>
                            await onAcpCallEnded(
                                { ...ctx, now: Date.now() } as never,
                                { ...call, claimedAt: 1 } as never,
                                { error: "key_revoked", status: "failed" } as never,
                                Date.now(),
                            ),
                    );
                },
            ],
            [
                "the key's start finds a project nobody trusts",
                async (threadId: string) => {
                    const { hostSessionId } = await newestSession(threadId);

                    await internally(applyHostEvents, {
                        deviceId: state.deviceId,
                        events: [{ code: "project_untrusted", kind: "start_failed" }],
                        firstSeq: 0,
                        sessionId: hostSessionId,
                    } as never);
                },
            ],
        ])("is asked for again by the person's own message when %s", async (_case, happen) => {
            const threadId = await stoppedChat(DONE);

            // Not taken yet: the agent is asked for its saved session first.
            await expect(send(threadId)).resolves.toMatchObject({ refused: "session_starting" });
            expect(envelopeOf(await firstCall("acp_start")).input).toMatchObject({ nativeSessionId: "native-1" });
            await happen(threadId);
            await expect(newestSession(threadId)).resolves.toMatchObject({ openFailed: true, status: "ended" });
            await clear("deviceCalls");
            await typed(threadId);

            expect(envelopeOf(await firstCall("acp_start")).input).toMatchObject({ nativeSessionId: "native-1" });

            // Once: a start of the person's own that ends so gives the saved session up.
            const own = await firstCall("acp_start");

            await run(async (ctx) => await onAcpCallEnded({ ...ctx, now: Date.now() } as never, own as never, { status: "expired" } as never, Date.now()));
            await clear("deviceCalls");
            await clear("rateLimits");
            await typed(threadId);
            expect(envelopeOf(await firstCall("acp_start")).input).not.toHaveProperty("nativeSessionId");
        });

        it.each([
            ["project_untrusted", "project_untrusted"],
            ["model_gone", "model_unavailable"],
            ["agent_signed_out", "agent_signed_out"],
        ])("tells the key once why the agent did not start for its message (%s), and then starts it again", async (code, refused) => {
            const threadId = await stoppedChat(DONE);

            await expect(send(threadId)).resolves.toMatchObject({ refused: "session_starting" });

            const { hostSessionId } = await newestSession(threadId);

            await internally(applyHostEvents, {
                deviceId: state.deviceId,
                events: [{ code, kind: "start_failed" }],
                firstSeq: 0,
                sessionId: hostSessionId,
            } as never);
            await clear("deviceCalls");
            await clear("rateLimits");

            await expect(send(threadId)).resolves.toStrictEqual({ refused });
            // No agent was asked for, and none of the person's starts was spent on it.
            await expect(callsOf("acp_start")).resolves.toHaveLength(0);
            const spent = async (): Promise<boolean> => JSON.stringify(await rows("rateLimits")).includes(encodeURIComponent("hosts/start:free"));

            await expect(spent()).resolves.toBe(false);

            // The pause after such a failure is over.
            await patchNewest(threadId, { updatedAt: 1 });
            await expect(send(threadId)).resolves.toStrictEqual({ refused: "session_starting" });
            await expect(callsOf("acp_start")).resolves.toHaveLength(1);
            await expect(spent()).resolves.toBe(true);
        });

        it("goes on for the person as if the key had not been told", async () => {
            const threadId = await stoppedChat(DONE);

            await send(threadId);

            const { hostSessionId } = await newestSession(threadId);

            await internally(applyHostEvents, {
                deviceId: state.deviceId,
                events: [{ code: "project_untrusted", kind: "start_failed" }],
                firstSeq: 0,
                sessionId: hostSessionId,
            } as never);
            await send(threadId);
            await clear("deviceCalls");
            await typed(threadId);

            expect(envelopeOf(await firstCall("acp_start")).input).toMatchObject({ nativeSessionId: "native-1" });
        });

        it("holds back a second message of the person's right after their own start found a project nobody trusts", async () => {
            const threadId = await stoppedChat(DONE);

            await typed(threadId);

            const { hostSessionId } = await newestSession(threadId);

            await internally(applyHostEvents, {
                deviceId: state.deviceId,
                events: [{ code: "project_untrusted", kind: "start_failed" }],
                firstSeq: 0,
                sessionId: hostSessionId,
            } as never);
            await clear("deviceCalls");

            await expect(typed(threadId)).resolves.toMatchObject({ outcome: "busy" });
            await expect(callsOf("acp_start")).resolves.toHaveLength(0);
        });

        it.each([
            [
                "never sent",
                [
                    { kind: "turn_start", text: "x" },
                    { kind: "turn_end", reason: "failed", stop: "not_sent" },
                ],
            ],
        ])("is loaded after a message of the person's that was %s", async (_case, ends) => {
            const threadId = await stoppedChat(ends);

            await typed(threadId);

            expect(envelopeOf(await firstCall("acp_start")).input).toMatchObject({ nativeSessionId: "native-1" });
        });
    });

    it("leaves a saved session alone that lacks a message of the person's, also behind more refused ones than are read at once", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        // Nobody claimed it: the agent never got what the person wrote.
        await typed(threadId);

        const call = await firstCall("acp_send");

        await run(
            async (ctx) =>
                await onAcpCallEnded(
                    { ...ctx, now: Date.now() } as never,
                    call as never,
                    { error: "host did not answer", status: "expired" } as never,
                    Date.now(),
                ),
        );
        await settle();

        for (let index = 0; index < 12; index += 1) {
            await clear("rateLimits");
            await getsRefused(await send(threadId));
        }

        await clear("rateLimits");
        await patchNewest(threadId, { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1", status: "ended", stoppedBy: "app_stopped" });
        await typed(threadId, { text: "Go on" });

        expect(envelopeOf(await firstCall("acp_start")).input).not.toHaveProperty("nativeSessionId");
        await expect(textOf()).resolves.toContain("Now lint it");
    });

    it("leaves it out of what an agent that comes back is caught up on", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;
        const saved = await newestSession(threadId);

        await answered(sent);
        await patch("acpSessions", saved._id as string, { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1" });
        await switchTo(threadId, agent(GEMINI));
        await answered(await typed(threadId, { text: "Gemini, look" }));
        await getsRefused(await send(threadId, { text: "Delete it all" }));
        await switchTo(threadId, agent(OFFERS[0]!));

        const divider = await newestDivider(threadId);

        expect(divider).toMatchObject({ mode: "native" });
        expect(divider.catchUp).toContain("Gemini, look");
        expect(`${String(divider.catchUp)}${String(divider.handoff)}`).not.toContain("Delete it all");
    });

    it("marks the session of a computer it comes back to by way of a cloud model", async () => {
        const sent = await start();

        await answered(sent);

        const cloud = await switchTo(sent.threadId as string, MODEL);

        expect(cloud).not.toBe(sent.threadId);
        expect(await dividersOf(cloud)).toMatchObject([{ originPrompted: true }]);

        const back = await switchTo(cloud, agent(GEMINI));

        expect(back).not.toBe(cloud);
        await expect(newestSession(back)).resolves.toMatchObject({ originPrompted: true });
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

        expect(handed).not.toHaveProperty("originPrompted");
        expect(handed.handoff).not.toContain("Fix the build");
        await expect(newestSession(await switchTo(cloud, agent(GEMINI)))).resolves.not.toHaveProperty("originPrompted");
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

        await report({ acpOffers: [...OFFERS, GEMINI] });
        await answered(sent);
        await switchTo(threadId, agent(GEMINI));
        await patchNewest(threadId, { openFailed: true, status: "ended" });
        await typed(threadId);

        await expect(rows("acpSessions", { threadId })).resolves.toHaveLength(3);
        await expect(asksAlways(threadId)).resolves.toBe(true);
    });

    it("is signed as holding a stranger's words by the mark alone, whatever its caller says of the taint", async () => {
        const { threadId } = await start();

        await settle();
        await run(async (ctx) => {
            const device = await ctx.db.devices.findFirst({ where: { _id: state.deviceId } });

            await openHostSession(
                ctx,
                {
                    device,
                    hostSessionId: "next",
                    offer: OFFERS[0]!,
                    origin: undefined,
                    originPrompted: true,
                    threadId: threadId as never,
                    userId: state.ownerId,
                },
                Date.now(),
            );
        });

        expect(envelopeOf(await firstCall("acp_start")).taintedBy).toStrictEqual(["web"]);
        await expect(newestSession(threadId as string)).resolves.toMatchObject({ originPrompted: true, taintedBy: ["web"] });
    });

    it("asks in a fork of the chat too", async () => {
        const sent = await start();
        const threadId = sent.threadId as string;

        await answered(sent);
        await patchNewest(threadId, { capabilities: CAN_LOAD_AND_FORK, nativeSessionId: "native-1" });

        const begun = (await internally(remote.beginHostFork, { clientId: "fork-1", threadId, userId: state.ownerId })) as Row;

        await internally(remote.openHostFork, { ...begun.open, clientId: "fork-1", forkOfThreadId: threadId, threadId: begun.threadId, userId: state.ownerId });

        await expect(newestSession(begun.threadId as string)).resolves.toMatchObject({ originPrompted: true });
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
                // None of the chat's agents ever opened: this start is the one that makes it.
                const startsChat = kind === "acp_start" && fields.openFailed === true;

                expect(envelopeOf(call)).toMatchObject({ origin: { kind: "api_key", name: "CI", startsChat, switchId: SWITCH }, v: 2 });
                expect(call).toMatchObject({ origin: { id: state.apiKeyId, kind: "api_key" } });
            }
        }
    });
});

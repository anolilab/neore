/** A turn of an agent linked to a model server: when it is sent, what is told while it waits, and how it ends when the server is gone. */
import { describe, expect, it, vi } from "vitest";

import type { SessionLink } from "../inference/session-link";
import { AgentSession } from "./session";
import { memoryAgent, readTranscript, transcriptPlayer } from "./testing/harness";

const GONE = "The linked server broke off.";

const setup = async () => {
    const agent = memoryAgent();
    const readiness = { resolve: (_failure: string | undefined): void => {} };
    const ready = new Promise<string | undefined>((resolve) => {
        readiness.resolve = resolve;
    });
    const link = {
        close: vi.fn(),
        failure: undefined as string | undefined,
        listen: vi.fn<SessionLink["listen"]>(),
        ownTurn: vi.fn(),
        ready: vi.fn<SessionLink["ready"]>(async (signal) => {
            signal.addEventListener("abort", () => {
                readiness.resolve(undefined);
            });

            return await ready;
        }),
    };
    const linkedServer = vi.fn();
    const turnEnded = vi.fn();
    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        folder: "/work",
        gate: {
            ask: async () => {
                return { outcome: "cancelled" };
            },
            cancelRequest: () => true,
            cancelSession: () => {},
        },
        link,
        observer: {
            linkedServer,
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded,
            turnStarted: () => {},
        },
        onChange: () => {},
        process: agent.process,
    });
    const steps = readTranscript("handshake-and-prompt");

    await Promise.all([session.start(), transcriptPlayer(agent).play(steps.slice(0, 4))]);

    const prompts = () => agent.written.filter((frame) => frame.method === "session/prompt");
    const answer = (frame: Record<string, unknown>) => {
        agent.say({ ...frame, id: prompts().at(-1)?.id as number });
    };

    return { agent, answer, link, linkedServer, prompts, readiness, session, turnEnded };
};

describe("a turn on a linked server", () => {
    it("holds the prompt until the server can be asked, and says while it waits", async () => {
        const { link, linkedServer, prompts, readiness, session } = await setup();

        session.send("say hi", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => link.listen.mock.calls.length).toBe(1);

        link.listen.mock.calls[0]?.[0](true);
        expect(linkedServer.mock.calls.map(([, turn, isWaiting]) => [turn, isWaiting])).toStrictEqual([
            ["turn-1", false],
            ["turn-1", true],
        ]);
        expect(session.summary()).toMatchObject({ status: "busy", waitsForServer: true });
        expect(prompts()).toHaveLength(0);

        link.listen.mock.calls[0]?.[0](false);
        readiness.resolve(undefined);
        await expect.poll(() => prompts().length).toBe(1);
        expect(session.summary()).not.toHaveProperty("waitsForServer");
    });

    it("ends as failed, with the reason, when the server does not come back; the agent never hears the prompt", async () => {
        const { prompts, readiness, session, turnEnded } = await setup();

        session.send("say hi", { origin: undefined, turnId: "turn-1" });
        readiness.resolve("The linked server did not come back.");

        await expect.poll(() => session.snapshot().status).toBe("idle");
        expect(session.snapshot().turns[0]).toMatchObject({ stopReason: "failed" });
        expect(turnEnded.mock.calls[0]?.slice(1, 4)).toStrictEqual(["turn-1", "failed", "The linked server did not come back."]);
        expect(prompts()).toHaveLength(0);
    });

    it("ends the wait at a Stop, without telling the agent", async () => {
        const { agent, link, prompts, session } = await setup();

        session.send("say hi", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => link.ready.mock.calls.length).toBe(1);
        session.cancel();

        await expect.poll(() => session.snapshot().status).toBe("idle");
        expect(session.snapshot().turns[0]?.stopReason).toBe("cancelled");
        expect(prompts()).toHaveLength(0);
        expect(agent.written.some((frame) => frame.method === "session/cancel")).toBe(false);
    });

    it.each([
        ["the agent answers with an error", { error: { code: -32_603, message: "Internal error: 424" } }],
        ["the agent ends its turn as if all was well", { result: { stopReason: "end_turn" } }],
    ])("ends the turn with the reason and keeps the session when the server breaks off and %s", async (_label, frame) => {
        const { answer, link, prompts, readiness, session, turnEnded } = await setup();

        readiness.resolve(undefined);
        session.send("say hi", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => prompts().length).toBe(1);

        link.failure = GONE;
        answer(frame);

        await expect.poll(() => session.snapshot().status).toBe("idle");
        expect(turnEnded.mock.calls[0]?.slice(1, 4)).toStrictEqual(["turn-1", "failed", GONE]);

        link.failure = undefined;
        session.send("again", { origin: undefined, turnId: "turn-2" });
        await expect.poll(() => prompts().length).toBe(2);
    });

    it("ends the turn alone for an error that is the agent's own, with its words", async () => {
        const { answer, prompts, readiness, session, turnEnded } = await setup();

        readiness.resolve(undefined);
        session.send("say hi", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => prompts().length).toBe(1);
        answer({ error: { code: -32_603, message: "crashed" } });

        await expect.poll(() => session.snapshot().status).toBe("idle");
        expect(turnEnded.mock.calls[0]?.slice(1, 4)).toStrictEqual(["turn-1", "failed", "crashed"]);
    });
});

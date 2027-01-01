/** An agent that answers one `session/prompt` with an error: that turn fails, and the session goes on while the agent is still there. */
import { describe, expect, it, vi } from "vitest";

import type { SessionObserver } from "./ingest";
import { AgentSession } from "./session";
import { memoryAgent, readTranscript, transcriptPlayer } from "./testing/harness";

const setup = async (observed: { turnEnded?: SessionObserver["turnEnded"] } = {}, cancelSettleMs = 50) => {
    const agent = memoryAgent();
    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        cancelSettleMs,
        folder: "/work",
        gate: {
            ask: async () => {
                return { outcome: "cancelled" };
            },
            cancelRequest: () => false,
            cancelSession: () => {},
        },
        observer: {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded: () => {},
            turnStarted: () => {},
            ...observed,
        },
        onChange: () => {},
        process: agent.process,
    });
    const steps = readTranscript("handshake-and-prompt");

    await Promise.all([session.start(), transcriptPlayer(agent).play(steps.slice(0, 4))]);

    const promptFrames = () => agent.written.filter((frame) => frame.method === "session/prompt");
    const fail = (index: number, error: Record<string, unknown>) => agent.say({ error, id: promptFrames()[index]?.id as number });

    return { agent, fail, promptFrames, session };
};

const CRASHED = { code: -32_603, message: "the tool crashed" };

describe("an agent's error to one prompt", () => {
    it("fails that turn with its words, and the next message runs in the same session", async () => {
        const turnEnded = vi.fn();
        const { fail, promptFrames, session } = await setup({ turnEnded });

        session.send("first", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => promptFrames().length).toBe(1);
        fail(0, CRASHED);

        await expect.poll(() => session.snapshot().status).toBe("idle");
        expect(session.snapshot().turns[0]).toMatchObject({ stopReason: "failed" });
        expect(turnEnded.mock.calls[0]?.slice(1, 4)).toStrictEqual(["turn-1", "failed", "the tool crashed"]);

        session.send("second", { origin: undefined, turnId: "turn-2" });
        await expect.poll(() => promptFrames().length).toBe(2);
    });

    it("leaves no tool call running", async () => {
        const { agent, fail, promptFrames, session } = await setup();

        session.send("run it", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => promptFrames().length).toBe(1);
        agent.say({
            method: "session/update",
            params: { sessionId: "sess_1", update: { kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "Tests", toolCallId: "call-1" } },
        });
        await expect.poll(() => session.snapshot().turns[0]?.tools[0]?.status).toBe("in_progress");
        fail(0, CRASHED);
        await expect.poll(() => session.snapshot().turns[0]?.stopReason).toBe("failed");

        expect(session.snapshot().turns[0]?.tools[0]?.status).toBe("failed");
    });

    it("holds the prompts queued behind it, and tells the backend's turn among them", async () => {
        const turnEnded = vi.fn();
        const { fail, promptFrames, session } = await setup({ turnEnded });
        const dropped = vi.fn();

        session.send("first", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => promptFrames().length).toBe(1);
        session.send("typed here", { onDropped: dropped, origin: undefined });
        session.send("from the web", { origin: undefined, turnId: "turn-3" });
        fail(0, CRASHED);
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(dropped).toHaveBeenCalledOnce();
        expect(session.snapshot().queued).toEqual([]);
        expect(turnEnded.mock.calls.find((call) => call[1] === "turn-3")?.slice(2, 4)).toStrictEqual(["failed", "Not sent: the message before it failed."]);
        expect(promptFrames()).toHaveLength(1);
    });

    it("keeps what a Stop kept: the queue runs after a stopped turn the agent answered with an error", async () => {
        const { fail, promptFrames, session } = await setup();

        session.send("first", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => promptFrames().length).toBe(1);
        session.send("second", { origin: undefined, turnId: "turn-2" });
        session.cancel({ keepQueue: true });
        fail(0, CRASHED);

        await expect.poll(() => promptFrames().length).toBe(2);
        expect(session.snapshot().turns[0]?.stopReason).toBe("cancelled");
    });

    it("keeps a late update of the failed turn out of the next one", async () => {
        const { agent, fail, promptFrames, session } = await setup({}, 300);
        const chunk = (text: string) =>
            agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { content: { text, type: "text" }, sessionUpdate: "agent_message_chunk" } } });

        session.send("first", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => promptFrames().length).toBe(1);
        fail(0, CRASHED);
        await expect.poll(() => session.snapshot().status).toBe("idle");
        session.send("second", { origin: undefined, turnId: "turn-2" });
        chunk("late");
        await expect.poll(() => promptFrames().length).toBe(2);
        chunk("fresh");
        await expect.poll(() => session.snapshot().turns[1]?.text).toBe("fresh");

        expect(session.snapshot().turns[0]?.text).toBe("late");
    });

    it.each([
        ["the code for an unknown session", { code: -32_002, message: "Resource not found" }],
        ["words that say the session is gone", { code: -32_603, message: "Session abc not found" }],
    ])("ends the session when the agent answers with %s", async (_name, error) => {
        const { fail, promptFrames, session } = await setup();

        session.send("first", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => promptFrames().length).toBe(1);
        fail(0, error);

        await expect.poll(() => session.snapshot().status).toBe("ended");
        expect(session.snapshot().turns[0]?.stopReason).toBe("failed");
    });
});

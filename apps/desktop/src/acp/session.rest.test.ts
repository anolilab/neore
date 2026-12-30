/** A session whose agent the person ended to free what it used: its reply is stopped, and its chat goes on with the next message. */
import { describe, expect, it, vi } from "vitest";

import type { AgentProcess } from "./process";
import { AgentSession } from "./session";
import { memoryAgent, readTranscript, transcriptPlayer } from "./testing/harness";

const setup = async (isBusy: boolean) => {
    const agent = memoryAgent();
    const stop = vi.fn(async () => {});
    const child: AgentProcess = { ...agent.process, stop };
    const turnEnded = vi.fn();
    const sessionEnded = vi.fn();
    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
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
            sessionEnded,
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded,
            turnStarted: () => {},
        },
        onChange: () => {},
        process: child,
    });
    const steps = readTranscript("handshake-and-prompt");

    await Promise.all([session.start(), transcriptPlayer(agent).play(steps.slice(0, 4))]);

    if (isBusy) {
        session.send("first", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => agent.written.some((frame) => frame.method === "session/prompt")).toBe(true);
    }

    return { session, sessionEnded, stop, turnEnded };
};

describe("ending an agent to free what it uses", () => {
    it("stops the running reply as a Stop does, ends the agent and leaves the chat open", async () => {
        const { session, sessionEnded, stop, turnEnded } = await setup(true);

        await session.rest();

        expect(turnEnded.mock.calls[0]?.slice(1, 3)).toStrictEqual(["turn-1", "cancelled"]);
        expect(stop).toHaveBeenCalled();
        // Not `closed`, which would end the chat for good.
        expect(sessionEnded).toHaveBeenCalledExactlyOnceWith(session.id, "agent_ended");
    });

    it("ends an idle agent without a word about a reply", async () => {
        const { session, sessionEnded, turnEnded } = await setup(false);

        await session.rest();
        await session.rest();

        expect(turnEnded).not.toHaveBeenCalled();
        expect(sessionEnded).toHaveBeenCalledExactlyOnceWith(session.id, "agent_ended");
    });
});

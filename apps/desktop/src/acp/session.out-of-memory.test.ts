/** An agent the kernel killed for lack of memory: its session and its running turn say so, not "the agent exited on SIGKILL". */
import { once } from "node:events";

import { describe, expect, it, vi } from "vitest";

import type { AgentExit, AgentProcess } from "./process";
import { AgentSession, OUT_OF_MEMORY } from "./session";
import { memoryAgent, readTranscript, transcriptPlayer } from "./testing/harness";

const setup = async (hadOomKill?: () => boolean) => {
    const agent = memoryAgent();
    let die: (end: AgentExit) => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
    const gone = new Promise<AgentExit>((resolve) => {
        die = resolve;
    });
    const child: AgentProcess = { ...agent.process, exited: gone, gone, ...(hadOomKill !== undefined && { hadOomKill }), stop: async () => {} };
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

    session.send("first", { origin: undefined, turnId: "turn-1" });
    await expect.poll(() => agent.written.some((frame) => frame.method === "session/prompt")).toBe(true);

    return { agent, die, session, sessionEnded, turnEnded };
};

const turnError = (turnEnded: ReturnType<typeof vi.fn>): unknown => turnEnded.mock.calls[0]?.slice(1, 4);

describe("an agent that ran out of memory", () => {
    it("says so in the running turn, also when its output closes before its exit is seen", async () => {
        const { agent, die, session, sessionEnded, turnEnded } = await setup(() => true);

        // The order the app sees a killed agent in: the pipes close, then the exit.
        const outputClosed = once(agent.process.stdout, "close");

        agent.process.stdout.destroy();
        agent.end();
        await outputClosed;
        die({ code: null, outOfMemory: true, signal: "SIGKILL" });

        await expect.poll(() => session.snapshot().status).toBe("ended");
        expect(turnError(turnEnded)).toStrictEqual(["turn-1", "failed", OUT_OF_MEMORY]);
        expect(sessionEnded).toHaveBeenCalledWith(session.id, "agent_ended");
    });

    it("says so in the running turn when its exit is seen first", async () => {
        const { die, session, turnEnded } = await setup(() => true);

        die({ code: null, outOfMemory: true, signal: "SIGKILL" });

        await expect.poll(() => session.snapshot().status).toBe("ended");
        expect(turnError(turnEnded)).toStrictEqual(["turn-1", "failed", OUT_OF_MEMORY]);
    });

    it("is not claimed for an agent killed with no out-of-memory kill", async () => {
        const { die, session, turnEnded } = await setup();

        die({ code: null, signal: "SIGKILL" });

        await expect.poll(() => session.snapshot().status).toBe("ended");
        expect(turnError(turnEnded)).toStrictEqual(["turn-1", "failed", "the agent exited on SIGKILL"]);
    });
});

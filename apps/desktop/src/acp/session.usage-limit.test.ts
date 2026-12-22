/** An agent whose account is out of quota (`-32003`): the turn says so and the session stays open. */
import { describe, expect, it } from "vitest";

import { turnEndEvent } from "./host-events";
import { RpcError } from "./rpc-error";
import { AgentSession } from "./session";
import { memoryAgent, readTranscript, transcriptPlayer } from "./testing/harness";
import { usageLimitOf } from "./usage-limit";

const RESETS_AT = "2026-12-23T10:00:00.000Z";

const setup = async () => {
    const agent = memoryAgent();
    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        folder: "/work",
        gate: {
            ask: async () => {
                return { outcome: "cancelled" };
            },
            cancelSession: () => {},
        },
        onChange: () => {},
        process: agent.process,
    });
    const steps = readTranscript("handshake-and-prompt");

    await Promise.all([session.start(), transcriptPlayer(agent).play(steps.slice(0, 4))]);

    return { agent, session };
};

const failPrompt = async (error: Record<string, unknown>) => {
    const { agent, session } = await setup();

    session.send("say hi", "turn-1");
    await expect.poll(() => agent.written.some((frame) => frame.method === "session/prompt")).toBe(true);
    agent.say({ error, id: agent.written.find((frame) => frame.method === "session/prompt")?.id as number });
    await expect.poll(() => session.snapshot().turns[0]?.stopReason).toBeDefined();

    return session;
};

describe("a usage-limit stop", () => {
    it("ends the turn as a usage limit with the agent's reset time, and keeps the session", async () => {
        const session = await failPrompt({ code: -32_003, data: { resetsAt: RESETS_AT }, message: "Quota exceeded" });

        expect(session.snapshot().turns[0]).toMatchObject({ resetAt: Date.parse(RESETS_AT), stopReason: "usage_limit" });
        await expect.poll(() => session.snapshot().status).toBe("idle");
    });

    it("invents no reset time", () => {
        expect(usageLimitOf(new RpcError(-32_003, "Quota exceeded"))).toEqual({});
        expect(usageLimitOf(new RpcError(-32_003, "Quota exceeded", { resetsAt: "soon" }))).toEqual({});
    });

    it("is told by the code, never by the message", () => {
        expect(usageLimitOf(new RpcError(-32_603, "usage limit reached"))).toBeUndefined();
    });

    it("goes to the backend as a failure with a field an older backend drops", () => {
        expect(turnEndEvent("failed", "Quota exceeded", undefined, { resetAt: 5 })).toEqual({
            error: "Quota exceeded",
            kind: "turn_end",
            reason: "failed",
            usageLimit: { resetAt: 5 },
        });
    });
});

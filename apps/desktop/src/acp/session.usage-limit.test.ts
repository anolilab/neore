/** An agent whose account is out of quota (`-32003`): the turn says so and the session stays open. */
import { describe, expect, it, vi } from "vitest";

import { turnEndEvent } from "./host-events";
import type { SessionObserver } from "./ingest";
import type { QuotaPool } from "./quota";
import { RpcError } from "./rpc-error";
import { AgentSession } from "./session";
import { memoryAgent, readTranscript, transcriptPlayer } from "./testing/harness";
import { usageLimitOf } from "./usage-limit";

const RESETS_AT = "2026-12-23T10:00:00.000Z";

const setup = async (observed: { turnEnded?: SessionObserver["turnEnded"] } = {}, onQuota?: (pools: QuotaPool[]) => void) => {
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
        onQuota,
        process: agent.process,
    });
    const steps = readTranscript("handshake-and-prompt");

    await Promise.all([session.start(), transcriptPlayer(agent).play(steps.slice(0, 4))]);

    return { agent, session };
};

const failPrompt = async (error: Record<string, unknown>) => {
    const { agent, session } = await setup();

    session.send("say hi", { origin: undefined, turnId: "turn-1" });
    await expect.poll(() => agent.written.some((frame) => frame.method === "session/prompt")).toBe(true);
    agent.say({ error, id: agent.written.find((frame) => frame.method === "session/prompt")?.id as number });
    await expect.poll(() => session.snapshot().turns[0]?.stopReason).toBeDefined();

    return session;
};

describe("a quota report", () => {
    it("reaches the app from an open session, and one that is no snapshot does not", async () => {
        const onQuota = vi.fn();
        const { agent } = await setup({}, onQuota);

        agent.say({ method: "quota/status_update", params: { pools: "none" } });
        agent.say({ method: "quota/status_update", params: { pools: [{ label: "Plan usage", meters: [{ label: "Weekly limit", meterId: "w", usedPercent: 12 }], poolId: "plan" }] } });

        await expect.poll(() => onQuota.mock.calls).toEqual([[[{ id: "plan", label: "Plan usage", meters: [{ id: "w", label: "Weekly limit", usedPercent: 12 }] }]]]);
    });
});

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
        expect(turnEndEvent("failed", "Quota exceeded", { usageLimit: { resetAt: 5 } })).toEqual({
            error: "Quota exceeded",
            kind: "turn_end",
            reason: "failed",
            usageLimit: { resetAt: 5 },
        });
    });

    it("holds the queued prompts instead of running each into the same limit", async () => {
        const { agent, session } = await setup();
        const dropped = vi.fn();
        const promptFrames = () => agent.written.filter((frame) => frame.method === "session/prompt");

        session.send("first", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => promptFrames().length).toBe(1);
        expect(session.send("second", { onDropped: dropped, origin: undefined })).toEqual({ position: 1, status: "queued" });

        agent.say({ error: { code: -32_003, message: "Quota exceeded" }, id: promptFrames()[0]?.id as number });
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(dropped).toHaveBeenCalledOnce();
        expect(session.snapshot().queued).toEqual([]);
        // Held prompts are not running work: the quit guard has nothing to ask about.
        expect(session.working()).toBe(false);
        expect(promptFrames()).toHaveLength(1);
    });

    it("leaves no tool call running", async () => {
        const { agent, session } = await setup();

        session.send("run it", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => agent.written.some((frame) => frame.method === "session/prompt")).toBe(true);
        agent.say({
            method: "session/update",
            params: { sessionId: "sess_1", update: { kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "Tests", toolCallId: "call-1" } },
        });
        await expect.poll(() => session.snapshot().turns[0]?.tools[0]?.status).toBe("in_progress");

        agent.say({ error: { code: -32_003, message: "Quota exceeded" }, id: agent.written.find((frame) => frame.method === "session/prompt")?.id as number });
        await expect.poll(() => session.snapshot().turns[0]?.stopReason).toBe("usage_limit");

        expect(session.snapshot().turns[0]?.tools[0]?.status).toBe("failed");
    });

    it("tells a held prompt the backend queued when the limit resets", async () => {
        const turnEnded = vi.fn();
        const { agent, session } = await setup({ turnEnded });

        session.send("first", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => agent.written.some((frame) => frame.method === "session/prompt")).toBe(true);
        session.send("second", { origin: undefined, turnId: "turn-2" });
        agent.say({
            error: { code: -32_003, data: { resetsAt: RESETS_AT }, message: "Quota exceeded" },
            id: agent.written.find((frame) => frame.method === "session/prompt")?.id as number,
        });
        await expect.poll(() => turnEnded.mock.calls.length).toBe(2);

        expect(turnEnded.mock.calls.find((call) => call[1] === "turn-2")?.[4]).toMatchObject({ resetAt: Date.parse(RESETS_AT) });
    });

    it("holds a queue a Stop kept when the limit answers the stopped turn", async () => {
        const { agent, session } = await setup();
        const dropped = vi.fn();
        const promptFrames = () => agent.written.filter((frame) => frame.method === "session/prompt");

        session.send("first", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => promptFrames().length).toBe(1);
        session.send("second", { onDropped: dropped, origin: undefined });
        session.cancel({ keepQueue: true });
        agent.say({ error: { code: -32_003, message: "Quota exceeded" }, id: promptFrames()[0]?.id as number });
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(dropped).toHaveBeenCalledOnce();
        expect(promptFrames()).toHaveLength(1);
    });
});

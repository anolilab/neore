/**
 * The app's own lines about a session (`tell`): the chat shows them with the reply, and those meant for the agent go in front of its next
 * prompt, once and in order. A command stays a command, and a line for the chat alone never reaches the agent.
 */
import { describe, expect, it, vi } from "vitest";

import type { PermissionGate } from "./permission";
import { AgentSession } from "./session";
import type { MemoryAgent } from "./testing/harness";
import { memoryAgent } from "./testing/harness";

const gate: PermissionGate = {
    ask: async () => {
        return { optionId: "no", outcome: "selected" };
    },
    cancelRequest: () => false,
    cancelSession: () => {},
} as never;

const forBoth = { onSaid: () => {}, onTold: () => {} };

const frameFor = async (agent: MemoryAgent, method: string, nth = 1): Promise<Record<string, unknown>> => {
    await expect.poll(() => agent.written.filter((frame) => frame.method === method).length).toBeGreaterThanOrEqual(nth);

    return agent.written.filter((frame) => frame.method === method)[nth - 1] ?? {};
};

const open = async () => {
    const agent = memoryAgent();
    const session = new AgentSession({ agentKey: "claude", agentLabel: "Claude Code", appVersion: "9.9.9", folder: "/work", gate, onChange: () => {}, process: agent.process });
    const started = session.start();
    const initialize = await frameFor(agent, "initialize");

    agent.say({ id: initialize.id, result: { agentCapabilities: {}, protocolVersion: 1 } });

    const created = await frameFor(agent, "session/new");

    agent.say({ id: created.id, result: { sessionId: "sess_1" } });
    await started;

    return { agent, session };
};

/** What the agent was given as the nth prompt, and that turn ended. */
const prompted = async (agent: MemoryAgent, nth: number): Promise<string> => {
    const frame = await frameFor(agent, "session/prompt", nth);

    agent.say({ id: frame.id, result: { stopReason: "end_turn" } });

    return ((frame.params as { prompt: { text: string }[] }).prompt[0] as { text: string }).text;
};

const idle = async (session: AgentSession): Promise<void> => {
    await expect.poll(() => session.summary().status).toBe("idle");
};

describe("the app's own lines about a session", () => {
    it("go in front of the next prompt, once and in order, and start the reply", async () => {
        const { agent, session } = await open();

        session.tell("first note", forBoth);
        session.tell("second note", forBoth);
        session.send("go on");

        expect(await prompted(agent, 1)).toBe("first note\n\nsecond note\n\ngo on");
        await idle(session);
        expect(session.snapshot().turns[0]).toMatchObject({ text: "first note\n\nsecond note\n\n", user: "go on" });

        session.send("and again");
        expect(await prompted(agent, 2)).toBe("and again");
    });

    it("wait behind a command, which stays first, and reach the agent with the prompt after it", async () => {
        const { agent, session } = await open();

        session.tell("a note", forBoth);
        session.send("/compact");

        expect(await prompted(agent, 1)).toBe("/compact");
        await idle(session);

        session.send("go on");
        expect(await prompted(agent, 2)).toBe("a note\n\ngo on");
    });

    it("stay unsaid where the reply has no room for the whole of them, and are shown with the next one", async () => {
        const { agent, session } = await open();
        const onSaid = vi.fn();

        session.send("go on");

        const frame = await frameFor(agent, "session/prompt");

        agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { content: { text: "x".repeat(255_995), type: "text" }, sessionUpdate: "agent_message_chunk" } } });
        await expect.poll(() => session.snapshot().turns[0]?.text.length).toBe(255_995);

        // Five characters are left: part of the line would fit.
        session.tell("a note", { onSaid });
        expect(onSaid).not.toHaveBeenCalled();
        expect(session.snapshot().turns[0]?.text).toHaveLength(255_995);
        agent.say({ id: frame.id, result: { stopReason: "end_turn" } });
        await idle(session);

        session.send("next");
        await prompted(agent, 2);
        await idle(session);
        expect(session.snapshot().turns[1]?.text).toBe("a note\n\n");
        expect(onSaid).toHaveBeenCalledOnce();
    });

    it("count as heard only once the agent answered: a prompt that failed is given them again", async () => {
        const { agent, session } = await open();
        const onTold = vi.fn();

        session.tell("a note", { onSaid: () => {}, onTold });
        session.send("go on");

        const failed = await frameFor(agent, "session/prompt");

        expect(onTold).not.toHaveBeenCalled();
        agent.say({ error: { code: -32_603, message: "no" }, id: failed.id });
        await idle(session);
        expect(onTold).not.toHaveBeenCalled();

        session.send("again");
        expect(await prompted(agent, 2)).toBe("a note\n\nagain");
        await idle(session);
        expect(onTold).toHaveBeenCalledOnce();
    });

    it("never reach the agent when they are for the chat alone", async () => {
        const { agent, session } = await open();

        session.tell("did not run: not approved", { onSaid: () => {} });
        session.send("go on");

        expect(await prompted(agent, 1)).toBe("go on");
        await idle(session);
        expect(session.snapshot().turns[0]?.text).toContain("did not run: not approved");

        session.send("and again");
        expect(await prompted(agent, 2)).toBe("and again");
    });

    it("are set on lines of their own in the middle of a reply", async () => {
        const { agent, session } = await open();

        session.send("go on");

        const frame = await frameFor(agent, "session/prompt");

        agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { content: { text: "Working on", type: "text" }, sessionUpdate: "agent_message_chunk" } } });
        await expect.poll(() => session.snapshot().turns[0]?.text).toBe("Working on");

        session.tell("setup failed", forBoth);

        expect(session.snapshot().turns[0]?.text).toBe("Working on\n\nsetup failed\n\n");
        agent.say({ id: frame.id, result: { stopReason: "end_turn" } });
        await idle(session);

        session.send("next");
        expect(await prompted(agent, 2)).toBe("setup failed\n\nnext");
    });
});

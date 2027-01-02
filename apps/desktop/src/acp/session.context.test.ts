/**
 * Account guidance on a send (`context-frame.ts`): the agent's request carries it as a block of its own in front of the
 * person's text, and nothing else does. The observer, the turn the window shows and the backend's record of the turn all
 * hold the typed text alone.
 */
import { describe, expect, it } from "vitest";

import type { SessionObserver } from "./ingest";
import { declineGate } from "./permission";
import { AgentSession } from "./session";
import { acpSchema, memoryAgent, readTranscript, transcriptPlayer } from "./testing/harness";

const GUIDANCE = "Project rule: use tabs.\nSkill /ship: run the tests first.";

const setup = async (stderr = "") => {
    const told: unknown[][] = [];
    const record =
        (name: string) =>
        (...args: unknown[]): void => {
            told.push([name, ...args.slice(1)]);
        };
    const observer: SessionObserver = {
        permissionRequested: record("permissionRequested"),
        permissionResolved: record("permissionResolved"),
        sessionEnded: () => {},
        sessionOpened: () => {},
        text: record("text"),
        thought: record("thought"),
        tool: record("tool"),
        turnEnded: record("turnEnded"),
        turnReceived: record("turnReceived"),
        turnStarted: record("turnStarted"),
    };
    const agent = memoryAgent();
    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        folder: "/work",
        gate: declineGate,
        hostInfo: { agentKey: "example", agentLabel: "Example", folderId: "f1", folderLabel: "neore" },
        observer,
        onChange: () => {},
        process: { ...agent.process, stderrTail: () => stderr },
    });
    const steps = readTranscript("handshake-and-prompt");

    await Promise.all([session.start(), transcriptPlayer(agent).play(steps.slice(0, 4))]);

    return { agent, session, told };
};

const prompts = (agent: { written: { method?: unknown; params?: unknown }[] }): { prompt: { text: string; type: string }[]; sessionId: string }[] =>
    agent.written.filter((frame) => frame.method === "session/prompt").map((frame) => frame.params as { prompt: { text: string; type: string }[]; sessionId: string });

describe("a send with account guidance", () => {
    it("asks the agent with two blocks, the framed guidance first and the typed text second, and the request passes the schema", async () => {
        const { agent, session } = await setup();

        session.send("say hi", { context: GUIDANCE, origin: undefined, turnId: "turn-1" });

        const [request] = prompts(agent);

        expect(request?.prompt).toHaveLength(2);
        expect(request?.prompt[0]?.text).toContain(GUIDANCE);
        expect(request?.prompt[0]?.text).toContain("not a request in this turn");
        expect(request?.prompt[1]).toEqual({ text: "say hi", type: "text" });
        expect(acpSchema("PromptRequest").safeParse(request).success).toBe(true);
    });

    it("keeps the guidance out of the turn, the observer and the snapshot: all of them hold exactly the typed text", async () => {
        const { agent, session, told } = await setup();

        session.send("say hi", { context: GUIDANCE, origin: undefined, turnId: "turn-1" });

        expect(told.filter(([name]) => name === "turnReceived" || name === "turnStarted")).toEqual([
            ["turnReceived", "turn-1", "say hi"],
            ["turnStarted", "turn-1", "say hi", { carriesHandoff: false, typed: false }],
        ]);
        expect(session.snapshot().turns[0]?.user).toBe("say hi");
        expect(JSON.stringify(session.snapshot())).not.toContain("tabs");
        expect(JSON.stringify(told)).not.toContain("tabs");
        expect(prompts(agent)).toHaveLength(1);
    });

    it("puts a pending handoff in the typed text's block and the guidance in front of both", async () => {
        const { agent, session } = await setup();

        session.send("say hi", { context: GUIDANCE, handoff: "HANDOFF", origin: undefined, turnId: "turn-1" });

        const [request] = prompts(agent);

        expect(request?.prompt[0]?.text).toContain(GUIDANCE);
        expect(request?.prompt[1]?.text).toBe("HANDOFF\n\nsay hi");
    });

    it("carries the guidance of a send that waited behind a running turn, and not the earlier turn's", async () => {
        const { agent, session } = await setup();

        session.send("first", { origin: undefined, turnId: "turn-1" });
        await expect.poll(() => prompts(agent).length).toBe(1);
        expect(session.send("second", { context: GUIDANCE, origin: undefined, turnId: "turn-2" })).toEqual({ position: 1, status: "queued" });

        agent.say({ id: agent.written.find((frame) => frame.method === "session/prompt")?.id as number, result: { stopReason: "end_turn" } });
        await expect.poll(() => prompts(agent).length).toBe(2);

        const [first, second] = prompts(agent);

        expect(first?.prompt).toEqual([{ text: "first", type: "text" }]);
        expect(second?.prompt).toHaveLength(2);
        expect(second?.prompt[0]?.text).toContain(GUIDANCE);
        expect(second?.prompt[1]).toEqual({ text: "second", type: "text" });
    });

    it("tells the observer a fixed reason, not the agent's error, when a prompt that carried guidance fails", async () => {
        const { agent, session, told } = await setup();

        session.send("say hi", { context: GUIDANCE, origin: undefined, turnId: "turn-1" });

        const prompt = agent.written.find((frame) => frame.method === "session/prompt");

        // An agent that echoes what it was sent in its error.
        agent.say({ error: { code: -32_603, message: `cannot read: ${GUIDANCE}` }, id: prompt?.id as number });
        await expect.poll(() => told.some(([name]) => name === "turnEnded")).toBe(true);

        expect(JSON.stringify(told)).not.toContain("tabs");
        expect(told.find(([name]) => name === "turnEnded")).toEqual(["turnEnded", "turn-1", "failed", "the agent did not take the prompt", { durationMs: expect.any(Number) }]);
    });

    it("leaves the agent's stderr out of why a session that received guidance ended, and keeps it for one that did not", async () => {
        const echoed = `panic while reading: ${GUIDANCE}`;
        const guided = await setup(echoed);

        guided.session.send("say hi", { context: GUIDANCE, origin: undefined, turnId: "turn-1" });
        await guided.agent.process.stop();
        await expect.poll(() => guided.told.some(([name]) => name === "turnEnded")).toBe(true);

        expect(JSON.stringify(guided.told)).not.toContain("tabs");
        expect(guided.told.find(([name]) => name === "turnEnded")?.[3]).toBe("the agent exited on SIGTERM");

        const plain = await setup(echoed);

        plain.session.send("say hi", { origin: undefined, turnId: "turn-1" });
        await plain.agent.process.stop();
        await expect.poll(() => plain.told.some(([name]) => name === "turnEnded")).toBe(true);

        expect(plain.told.find(([name]) => name === "turnEnded")?.[3]).toContain("panic while reading");
    });

    it("keeps the fixed reason for a later prompt without guidance once the session has been given some", async () => {
        const { agent, session, told } = await setup();

        session.send("first", { context: GUIDANCE, origin: undefined, turnId: "turn-1" });

        const first = agent.written.find((frame) => frame.method === "session/prompt");

        agent.say({ id: first?.id as number, result: { stopReason: "end_turn" } });
        await expect.poll(() => told.some(([name]) => name === "turnEnded")).toBe(true);

        // The person switched guidance off since; the agent still holds what it was given, and quotes it.
        session.send("second", { origin: undefined, turnId: "turn-2" });

        const second = agent.written.findLast((frame) => frame.method === "session/prompt");

        agent.say({ error: { code: -32_603, message: `cannot read: ${GUIDANCE}` }, id: second?.id as number });
        await expect.poll(() => told.filter(([name]) => name === "turnEnded").length).toBe(2);

        expect(JSON.stringify(told)).not.toContain("tabs");
        expect(told.findLast(([name]) => name === "turnEnded")).toEqual(["turnEnded", "turn-2", "failed", "the agent did not take the prompt", { durationMs: expect.any(Number) }]);
    });

    it("leaves the agent's stderr out of why a session that may hold guidance failed to start, and keeps it for any other", async () => {
        const failedStart = async (options: { forkSessionId?: string; guidanceMayBeHeld?: boolean; resumeSessionId?: string }): Promise<string> => {
            const agent = memoryAgent();
            const session = new AgentSession({
                ...options,
                agentKey: "example",
                agentLabel: "Example",
                appVersion: "9.9.9",
                folder: "/work",
                gate: declineGate,
                onChange: () => {},
                process: { ...agent.process, stderrTail: () => `panic: ${GUIDANCE}` },
            });
            const started = session.start();

            await agent.process.stop();

            try {
                await started;

                return "started";
            } catch (error) {
                return (error as Error).message;
            }
        };

        expect(await failedStart({ guidanceMayBeHeld: true, resumeSessionId: "saved-1" })).toBe("the agent exited on SIGTERM");
        expect(await failedStart({ forkSessionId: "saved-1", guidanceMayBeHeld: true })).toBe("the agent exited on SIGTERM");
        // History is loaded while the switch is off, or the session is new: nothing says the agent holds guidance, so stderr stays.
        expect(await failedStart({ resumeSessionId: "saved-1" })).toContain("panic:");
        expect(await failedStart({ guidanceMayBeHeld: true })).toContain("panic:");
        expect(await failedStart({})).toContain("panic:");
    });

    it("tells a failed start in the app's words, not the agent's, when the agent may hold guidance", async () => {
        const failedStart = async (guidanceMayBeHeld: boolean): Promise<string> => {
            const agent = memoryAgent();
            const session = new AgentSession({
                agentKey: "example",
                agentLabel: "Example",
                appVersion: "9.9.9",
                folder: "/work",
                gate: declineGate,
                guidanceMayBeHeld,
                onChange: () => {},
                process: agent.process,
                resumeSessionId: "saved-1",
            });
            const started = session.start();

            await expect.poll(() => agent.written.length).toBe(1);
            // The agent refuses its handshake and quotes what it holds, as the request after a failed load or fork can be refused too.
            agent.say({ error: { code: -32_603, message: `cannot start: ${GUIDANCE}` }, id: agent.written[0]?.id as number });

            try {
                await started;

                return "started";
            } catch (error) {
                return (error as Error).message;
            }
        };

        expect(await failedStart(true)).toBe("the agent could not start the session");
        expect(await failedStart(false)).toContain("cannot start:");
    });

    it("keeps the app's own words for an agent on another protocol version, though the agent may hold guidance", async () => {
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: declineGate,
            guidanceMayBeHeld: true,
            onChange: () => {},
            process: { ...agent.process, stderrTail: () => `panic: ${GUIDANCE}` },
            resumeSessionId: "saved-1",
        });
        const started = session.start();

        await expect.poll(() => agent.written.length).toBe(1);
        agent.say({ id: agent.written[0]?.id as number, result: { protocolVersion: 999 } });

        let failure = "started";

        try {
            await started;
        } catch (error) {
            failure = (error as Error).message;
        }

        expect(failure).toContain("this agent is too new");
        expect(failure).not.toContain(GUIDANCE);
    });

    it("keeps the agent's own error for a prompt that carried no guidance", async () => {
        const { agent, session, told } = await setup();

        session.send("say hi", { origin: undefined, turnId: "turn-1" });

        const prompt = agent.written.find((frame) => frame.method === "session/prompt");

        agent.say({ error: { code: -32_603, message: "the model is overloaded" }, id: prompt?.id as number });
        await expect.poll(() => told.some(([name]) => name === "turnEnded")).toBe(true);

        expect(told.find(([name]) => name === "turnEnded")?.[3]).toContain("the model is overloaded");
    });
});

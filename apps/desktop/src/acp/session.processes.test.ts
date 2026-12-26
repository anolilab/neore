/**
 * The person's control of Neore's own agent's background processes (`neore/processes`, `neore/stopProcess`): offered only for the core's
 * first-party agent that said in its handshake it keeps some (its `s4b` arm), on this computer and while it runs; asked of the agent
 * itself with its own session id; and what comes back is read as untrusted.
 */
import { describe, expect, it } from "vitest";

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

const SCRUBBED_MESSAGE = /^unknown session \[secret removed\] x+…$/u;

const frameFor = async (agent: MemoryAgent, method: string): Promise<Record<string, unknown>> => {
    await expect.poll(() => agent.written.some((frame) => frame.method === method)).toBe(true);

    return agent.written.find((frame) => frame.method === method) ?? {};
};

interface Opening {
    firstParty?: boolean;
    folderIsRemote?: boolean;
    /** What the agent says in the handshake's `_meta`. */
    meta?: Record<string, unknown>;
}

const open = async (opening: Opening = {}) => {
    const agent = memoryAgent();
    const scrubbed = { ...agent.process, scrub: (text: string) => text.replaceAll("sk-planted", "[secret removed]") };
    const session = new AgentSession({
        agentKey: "neore",
        agentLabel: "Neore",
        appVersion: "9.9.9",
        folder: "/work",
        gate,
        onChange: () => {},
        process: scrubbed,
        ...opening.firstParty === true && { firstParty: true },
        ...opening.folderIsRemote === true && { folderIsRemote: true },
    });
    const started = session.start();
    const initialize = await frameFor(agent, "initialize");

    agent.say({ id: initialize.id, result: { agentCapabilities: {}, protocolVersion: 1, ...opening.meta !== undefined && { _meta: opening.meta } } });

    const opened = await frameFor(agent, "session/new");

    agent.say({ id: opened.id, result: { sessionId: "sess_1" } });
    await started;

    return { agent, session };
};

const ROW = { command: "npm run dev", id: "p1", outputBytes: 4, runtimeMs: 2000, startedAt: 1_700_000_000_000, state: "running" };

/** Answers the agent's `nth` request for `method` (the first by default) with `result`, or an error. */
const answer = async (agent: MemoryAgent, method: string, reply: { error?: { code: number; message: string }; result?: unknown }, nth = 1): Promise<Record<string, unknown>> => {
    await expect.poll(() => agent.written.filter((frame) => frame.method === method).length).toBeGreaterThanOrEqual(nth);

    const request = agent.written.filter((frame) => frame.method === method)[nth - 1] ?? {};

    agent.say({ id: request.id, ...reply });

    return request;
};

describe("process control", () => {
    it("is offered only for Neore's own agent, on this computer, that said it keeps processes", async () => {
        const full = await open({ firstParty: true, meta: { "neore/processes": true } });
        const other = await open({ meta: { "neore/processes": true } });
        const silent = await open({ firstParty: true });
        const server = await open({ firstParty: true, folderIsRemote: true, meta: { "neore/processes": true } });
        const wrong = await open({ firstParty: true, meta: { "neore/processes": "yes" } });

        expect(full.session.processControl).toBe(true);
        expect(full.session.summary()).toMatchObject({ processControl: true });

        await Promise.all(
            [other, silent, server, wrong].map(async ({ session }) => {
                expect(session.processControl).toBe(false);
                expect(session.summary()).not.toHaveProperty("processControl");
                await expect(session.backgroundProcesses()).rejects.toThrow("keeps no background processes you can stop");
                await expect(session.stopBackgroundProcess("p1")).rejects.toThrow("keeps no background processes you can stop");
            }),
        );

        // Nothing was asked of an agent that does not have the requests.
        for (const { agent } of [other, silent, server, wrong]) {
            expect(agent.written.some((frame) => String(frame.method).startsWith("neore/"))).toBe(false);
        }
    });

    it("is gone once the session ended", async () => {
        const { agent, session } = await open({ firstParty: true, meta: { "neore/processes": true } });

        await session.close();
        agent.end();

        expect(session.processControl).toBe(false);
        expect(session.summary()).not.toHaveProperty("processControl");
    });
});

describe("the list", () => {
    it("asks the agent for its own session and reads the rows, scrubbing the command again", async () => {
        const { agent, session } = await open({ firstParty: true, meta: { "neore/processes": true } });
        const listing = session.backgroundProcesses();
        const request = await answer(agent, "neore/processes", { result: { processes: [{ ...ROW, command: "echo sk-planted" }, { id: "p2" }] } });

        expect(request.params).toEqual({ sessionId: "sess_1" });
        expect(await listing).toEqual([{ command: "echo [secret removed]", id: "p1", outputBytes: 4, runtimeMs: 2000, startedAt: 1_700_000_000_000, state: "running" }]);
    });

    it("cuts the agent's words without splitting an emoji at the limit", async () => {
        const { agent, session } = await open({ firstParty: true, meta: { "neore/processes": true } });
        const failing = session.backgroundProcesses();

        await answer(agent, "neore/processes", { error: { code: -32_602, message: `${"x".repeat(198)}\u{1F600} more` } });
        await expect(failing).rejects.toThrow(`${"x".repeat(198)}…`);
    });

    it("fails with the agent's words, scrubbed and short, and refuses what is not a list", async () => {
        const { agent, session } = await open({ firstParty: true, meta: { "neore/processes": true } });
        const failing = session.backgroundProcesses();

        await answer(agent, "neore/processes", { error: { code: -32_602, message: `unknown session sk-planted ${"x".repeat(500)}` } });
        await expect(failing).rejects.toThrow(SCRUBBED_MESSAGE);
        await expect(failing).rejects.toSatisfy((error: Error) => error.message.length <= 200);

        const odd = session.backgroundProcesses();

        await answer(agent, "neore/processes", { result: "nothing" }, 2);
        await expect(odd).rejects.toThrow("did not answer with a list");
    });
});

describe("a stop", () => {
    it("names the process and the agent's own session, and returns where it stands", async () => {
        const { agent, session } = await open({ firstParty: true, meta: { "neore/processes": true } });
        const stopping = session.stopBackgroundProcess("p1");
        const request = await answer(agent, "neore/stopProcess", { result: { process: { ...ROW, state: "stopped" } } });

        expect(request.params).toEqual({ id: "p1", sessionId: "sess_1" });
        expect(await stopping).toMatchObject({ id: "p1", state: "stopped" });
    });

    it("sends nothing for an id that is not a process handle", async () => {
        const { agent, session } = await open({ firstParty: true, meta: { "neore/processes": true } });

        await Promise.all(["", "p", "p1; rm -rf", "../p1", "P1", "1"].map(async (bad) => {
            await expect(session.stopBackgroundProcess(bad)).rejects.toThrow("not a process of this agent");
        }));

        expect(agent.written.some((frame) => frame.method === "neore/stopProcess")).toBe(false);
    });

    it("says when the agent refused it", async () => {
        const { agent, session } = await open({ firstParty: true, meta: { "neore/processes": true } });
        const stopping = session.stopBackgroundProcess("p9");

        await answer(agent, "neore/stopProcess", { error: { code: -32_602, message: "there is no process p9 in this session" } });
        await expect(stopping).rejects.toThrow("there is no process p9 in this session");
    });
});

describe("the policy for it", () => {
    it("is the same for any other agent: an agent that names itself Neore is not enough", async () => {
        const { session } = await open({ meta: { "neore/processes": true } });

        expect(session.processControl).toBe(false);
    });

    it("keeps the permission gate out of it: the person's own Stop asks nobody", async () => {
        const asked: unknown[] = [];
        const counting = {
            ask: async (request: unknown) => {
                asked.push(request);

                return { optionId: "no", outcome: "selected" };
            },
            cancelRequest: () => false,
            cancelSession: () => {},
        } as never;
        const agent = memoryAgent();
        const session = new AgentSession({ agentKey: "neore", agentLabel: "Neore", appVersion: "9.9.9", firstParty: true, folder: "/work", gate: counting, onChange: () => {}, process: agent.process });
        const started = session.start();
        const { id: initializeId } = await frameFor(agent, "initialize");

        agent.say({ id: initializeId, result: { _meta: { "neore/processes": true }, agentCapabilities: {}, protocolVersion: 1 } });

        const { id: openId } = await frameFor(agent, "session/new");

        agent.say({ id: openId, result: { sessionId: "sess_1" } });
        await started;

        const stopping = session.stopBackgroundProcess("p1");

        await answer(agent, "neore/stopProcess", { result: { process: { ...ROW, state: "stopped" } } });
        await stopping;

        expect(asked).toEqual([]);
    });
});

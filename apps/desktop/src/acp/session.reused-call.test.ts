/** An agent that gives a new call an id it used before: both calls show, each with its own output, and what names the id reaches the newest. */
import { describe, expect, it, vi } from "vitest";

import type { PermissionGate } from "./permission";
import { AgentSession } from "./session";
import { memoryAgent, readTranscript, transcriptPlayer } from "./testing/harness";

const setup = async (gate: PermissionGate) => {
    const agent = memoryAgent();
    const tool = vi.fn();
    const turnEnded = vi.fn();
    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        cancelSettleMs: 0,
        folder: "/work",
        gate,
        observer: {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool,
            turnEnded,
            turnStarted: () => {},
        },
        onChange: () => {},
        process: agent.process,
    });

    await Promise.all([session.start(), transcriptPlayer(agent).play(readTranscript("handshake-and-prompt").slice(0, 4))]);

    const prompts = () => agent.written.filter((frame) => frame.method === "session/prompt");
    const update = (body: Record<string, unknown>) => agent.say({ method: "session/update", params: { sessionId: "sess_1", update: body } });
    const printing = (text: string) => [{ content: { text, type: "text" }, type: "content" }];
    let turns = 0;
    const run = async (body: () => void) => {
        turns += 1;
        session.send("go", { origin: undefined, turnId: `turn-${String(turns)}` });
        await expect.poll(() => prompts().length).toBe(turns);
        body();
        agent.say({ id: prompts().at(-1)?.id as number, result: { stopReason: "end_turn" } });
        await expect.poll(() => turnEnded.mock.calls.length).toBe(turns);
    };

    return { agent, printing, run, session, tool, update };
};

const refuseAll: PermissionGate = {
    ask: async () => {
        return { outcome: "cancelled" };
    },
    cancelRequest: () => false,
    cancelSession: () => {},
};

describe("a call id used again", () => {
    it("in a later turn shows both calls, each with its own output", async () => {
        const { printing, run, session, tool, update } = await setup(refuseAll);

        await run(() => update({ content: printing("one"), kind: "execute", sessionUpdate: "tool_call", status: "completed", title: "First", toolCallId: "c1" }));
        await run(() => update({ content: printing("two"), kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "Second", toolCallId: "c1" }));
        await expect.poll(() => session.snapshot().turns[1]?.tools.length).toBe(1);

        const [first, second] = session.snapshot().turns;

        expect(first?.tools.map((call) => [call.id, call.title, call.status])).toEqual([["c1", "First", "completed"]]);
        expect(second?.tools.map((call) => [call.id, call.title])).toEqual([["c1#2", "Second"]]);
        expect(tool.mock.calls.map((call) => [call[1], call[2].id, call[2].output])).toEqual([
            ["turn-1", "c1", "one"],
            ["turn-2", "c1#2", "two"],
        ]);
    });

    it("again in the same turn after the first call finished shows both, and an update goes to the newest", async () => {
        const { printing, run, session, tool, update } = await setup(refuseAll);

        await run(() => {
            update({ content: printing("one"), kind: "execute", sessionUpdate: "tool_call", status: "completed", title: "First", toolCallId: "c1" });
            update({ kind: "execute", sessionUpdate: "tool_call", status: "pending", title: "Second", toolCallId: "c1" });
            update({ content: printing("two"), sessionUpdate: "tool_call_update", status: "completed", toolCallId: "c1" });
        });

        expect(session.snapshot().turns[0]?.tools.map((call) => [call.id, call.title, call.status])).toEqual([
            ["c1", "First", "completed"],
            ["c1#2", "Second", "completed"],
        ]);
        expect(tool.mock.calls.filter((call) => call[2].output === "two").map((call) => call[2].id)).toEqual(["c1#2"]);
        expect(tool.mock.calls.filter((call) => call[2].output === "one").map((call) => call[2].id)).toEqual(["c1"]);
    });

    it("keeps announcing one running call as one call", async () => {
        const { run, session, update } = await setup(refuseAll);

        await run(() => {
            update({ kind: "execute", sessionUpdate: "tool_call", status: "pending", title: "Run", toolCallId: "c1" });
            update({ kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "Run it", toolCallId: "c1" });
        });

        expect(session.snapshot().turns[0]?.tools.map((call) => [call.id, call.title])).toEqual([["c1", "Run it"]]);
    });

    it("binds a refused permission request to the newest call only", async () => {
        const gate: PermissionGate = {
            ask: async () => {
                return { optionId: "no", outcome: "selected" };
            },
            cancelRequest: () => false,
            cancelSession: () => {},
        };
        const { agent, run, session, update } = await setup(gate);

        await run(() => {
            update({ kind: "execute", sessionUpdate: "tool_call", status: "completed", title: "First", toolCallId: "c1" });
            update({ kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "Second", toolCallId: "c1" });
            agent.say({
                id: 90,
                method: "session/request_permission",
                params: { options: [{ kind: "reject_once", name: "No", optionId: "no" }], sessionId: "sess_1", toolCall: { toolCallId: "c1" } },
            });
        });
        await expect.poll(() => session.snapshot().turns[0]?.tools[1]?.status).toBe("declined");

        expect(session.snapshot().turns[0]?.tools.map((call) => call.status)).toEqual(["completed", "declined"]);
    });
});

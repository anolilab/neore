/**
 * What a session tells its observer (the poster that saves turns on the backend): the session opening, each turn,
 * its text, tool calls and permission requests, and how it ended. The observer is told in the order things
 * happen, never an "always" option, never a folder path, and never a value the user asked to mask.
 */
import { describe, expect, it, vi } from "vitest";

import type { HostSessionInfo, SessionObserver } from "./ingest";
import type { PermissionGate } from "./permission";
import { AgentSession } from "./session";
import { memoryAgent, readTranscript, transcriptPlayer } from "./testing/harness";

const HOST_INFO: HostSessionInfo = { agentKey: "example", agentLabel: "Example", folderId: "f1", folderLabel: "neore" };

/** What the backend is told when the session opens: the labels, the agent's own session id and what it advertised at the handshake. */
const OPENED = {
    ...HOST_INFO,
    capabilities: {
        groups: {
            identity: { models: [], reasoningEffort: { reason: "not_offered", supported: false } },
            sessions: {
                fork: { reason: "not_offered", supported: false },
                listNative: { reason: "not_offered", supported: false },
                load: { reason: "not_offered", supported: false },
            },
        },
        reportedAt: expect.any(Number),
        version: 1,
    },
    nativeSessionId: "sess_1",
};

const recorder = () => {
    const calls: unknown[][] = [];
    const record =
        (name: string) =>
        (...args: unknown[]): void => {
            calls.push([name, ...args.slice(1)]);
        };
    const observer: SessionObserver = {
        permissionRequested: record("permissionRequested"),
        permissionResolved: record("permissionResolved"),
        sessionEnded: () => {},
        sessionOpened: (_sessionId, info, threadId) => {
            calls.push(threadId === undefined ? ["sessionOpened", info] : ["sessionOpened", info, threadId]);
        },
        text: record("text"),
        thought: record("thought"),
        tool: record("tool"),
        turnEnded: record("turnEnded"),
        turnReceived: record("turnReceived"),
        turnStarted: record("turnStarted"),
    };

    return { calls, observer };
};

const start = async (
    gate: PermissionGate,
    observer: SessionObserver,
    secret?: { scrub: (text: string) => string; secretLength: number },
    remote?: { sessionId: string; threadId: string },
    fixture = "handshake-and-prompt",
) => {
    const agent = memoryAgent();
    const session = new AgentSession({
        ...remote,
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        folder: "/work",
        gate,
        hostInfo: HOST_INFO,
        observer,
        onChange: () => {},
        process: { ...agent.process, ...secret },
    });
    const player = transcriptPlayer(agent);
    const steps = readTranscript(fixture);

    await Promise.all([session.start(), player.play(steps.slice(0, 4))]);

    return { agent, player, session, steps };
};

const refuse: PermissionGate = {
    ask: async () => {
        return { outcome: "cancelled" };
    },
    cancelRequest: () => false,
    cancelSession: () => {},
};

describe("a session's observer", () => {
    it("is told what the agent reports about its usage, and only that", async () => {
        const { observer } = recorder();
        const reported: unknown[] = [];
        const watched: SessionObserver = {
            ...observer,
            sessionState: (_id, patch) => {
                reported.push(patch);
            },
        };
        const { agent, player, session, steps } = await start(refuse, watched, undefined, undefined, "usage-and-prompt");

        session.send("say hi");
        await player.play(steps.slice(4));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(reported).toEqual([{ usage: { cost: { amount: 0.42, currency: "USD" }, size: 200_000, used: 12_345 } }]);

        // A usage report after the turn has ended is still told: the observer is not limited to the current turn.
        agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { sessionUpdate: "usage_update", size: 200_000, used: 20_000 } } });
        await expect.poll(() => reported.length).toBe(2);

        expect(reported[1]).toMatchObject({ usage: { size: 200_000, used: 20_000 } });
    });

    it.each([1, 3, 7])("is never told the start of a masked value that the text's cap cut off, when it streams in pieces of %i characters", async (size) => {
        const { calls, observer } = recorder();
        const secret = { scrub: (text: string) => text.replaceAll("TOKEN-123", "***"), secretLength: 9 };
        const { agent, player, session, steps } = await start(refuse, observer, secret);
        const say = (text: string) =>
            agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { content: { text, type: "text" }, sessionUpdate: "agent_message_chunk" } } });

        session.send("say hi");
        await player.play(steps.slice(4, 5));
        // Five units short of the cap, then the value a piece at a time: the piece that crosses the cap holds only its first part.
        say("b".repeat(256_000 - 5));

        for (let at = 0; at < "TOKEN-123".length; at += size) {
            say("TOKEN-123".slice(at, at + size));
        }

        await player.play(steps.slice(8));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        const told = calls
            .filter(([name]) => name === "text")
            .map((call) => String(call[2]))
            .join("");

        expect(told.length).toBeGreaterThan(200_000);
        expect(told).not.toContain("TOK");
        expect(session.snapshot().turns.at(-1)?.text ?? "").not.toContain("TOK");
    });

    it("is told the tail of what a command tool printed, masked, and keeps it when a later update carries no content", async () => {
        const { calls, observer } = recorder();
        const secret = { scrub: (text: string) => text.replaceAll("TOKEN-123", "***"), secretLength: 9 };
        const { player, session, steps } = await start(refuse, observer, secret, undefined, "tool-output-and-prompt");

        session.send("say hi");
        await player.play(steps.slice(4));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(calls.filter(([name]) => name === "tool").map((call) => call[2])).toEqual([
            { id: "call_1", kind: "execute", status: "in_progress", title: "Run tests" },
            // While the call runs, the last eight characters are held back: they may start the value (see `outputTail`).
            { id: "call_1", kind: "execute", output: "3 pa", status: "in_progress", title: "Run tests" },
            { id: "call_1", kind: "execute", output: "3 passed ***", status: "completed", title: "Run tests" },
        ]);
        // The window's transcript never carries what the call printed.
        expect(JSON.stringify(session.snapshot())).not.toContain("passed");
    });

    it("is told each plan the agent sends for the turn, whole", async () => {
        const { observer } = recorder();
        const plans: unknown[] = [];
        const watched: SessionObserver = {
            ...observer,
            plan: (_id, turnId, entries) => {
                plans.push([turnId, entries]);
            },
        };
        const { player, session, steps } = await start(refuse, watched, undefined, undefined, "plan-and-prompt");

        session.send("say hi");
        await player.play(steps.slice(4));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        const [turn] = session.snapshot().turns;

        expect(plans).toEqual([
            [
                turn?.id,
                [
                    { content: "Read the code", priority: "high", status: "in_progress" },
                    { content: "Write the fix", priority: "medium", status: "pending" },
                ],
            ],
            [
                turn?.id,
                [
                    { content: "Read the code", priority: "high", status: "completed" },
                    { content: "Write the fix", priority: "medium", status: "in_progress" },
                ],
            ],
        ]);
    });

    it("is told the session opened, the turn, its text and its end, in order", async () => {
        const { calls, observer } = recorder();
        const { player, session, steps } = await start(refuse, observer);

        session.send("say hi");
        await player.play(steps.slice(4));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(calls).toEqual([
            ["sessionOpened", OPENED],
            ["turnStarted", expect.any(String), "say hi", { carriesHandoff: false, typed: false }],
            ["thought", expect.any(String), "thinking"],
            ["text", expect.any(String), "Hi"],
            ["text", expect.any(String), " there"],
            ["turnEnded", expect.any(String), "end_turn", undefined, { durationMs: expect.any(Number) }],
        ]);
    });

    it("is told a turn the agent says it could not answer failed, in the app's words, and the session takes the next prompt", async () => {
        const { calls, observer } = recorder();
        const { player, session, steps } = await start(refuse, observer, undefined, undefined, "turn-failed-meta");

        session.send("say hi");
        await player.play(steps.slice(4, 7));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(calls.at(-1)).toEqual(["turnEnded", expect.any(String), "failed", "the agent's model did not answer (rejected)", { durationMs: expect.any(Number) }]);
        expect(session.snapshot().turns[0]?.stopReason).toBe("failed");
        expect(session.snapshot().turns[0]).not.toHaveProperty("stoppedBy");

        session.send("try again");
        await player.play(steps.slice(7));
        await expect.poll(() => session.snapshot().turns[1]?.stopReason).toBe("end_turn");

        expect(session.snapshot().status).toBe("idle");
    });

    it("keeps the typed reason of a turn the agent's loop guard ended on the turn, apart from the words that tell it", async () => {
        const { observer } = recorder();
        const { player, session, steps } = await start(refuse, observer, undefined, undefined, "turn-failed-loop");

        session.send("say hi");
        await player.play(steps.slice(4, 7));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(session.snapshot().turns[0]).toMatchObject({ stoppedBy: "loop", stopReason: "failed" });
    });

    it("sees a tool call, a permission request without a path or an always option, and the cancel", async () => {
        const { calls, observer } = recorder();
        let release: (() => void) | undefined;
        const held: PermissionGate = {
            ask: async () =>
                await new Promise((resolve) => {
                    release = () => resolve({ outcome: "cancelled" });
                }),
            cancelRequest: () => false,
            cancelSession: () => release?.(),
        };
        const { player, session } = await start(held, observer);
        const steps = readTranscript("cancel-with-permission");

        session.send("run it");
        await player.play(steps.slice(0, 3));
        await expect.poll(() => release !== undefined).toBe(true);
        session.cancel();
        await player.play(steps.slice(3));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        const names = calls.map(([name]) => name);

        expect(names).toEqual(["sessionOpened", "turnStarted", "tool", "permissionRequested", "tool", "permissionResolved", "turnEnded"]);

        const request = calls.find(([name]) => name === "permissionRequested")?.[2] as Record<string, unknown>;

        expect(request).toMatchObject({ folder: "neore", kind: "permission_request", tool: "Run tests", toolKind: expect.any(String) });
        expect(JSON.stringify(request)).not.toContain("/work");
        expect(calls.find(([name]) => name === "permissionResolved")?.slice(2)).toEqual([expect.any(String), "cancelled"]);
        expect(calls.filter(([name]) => name === "tool").map((call) => (call[2] as { status: string }).status)).toEqual(["pending", "cancelled"]);
        expect(calls.at(-1)).toEqual(["turnEnded", expect.any(String), "cancelled", undefined, { durationMs: expect.any(Number) }]);
    });

    it("closes a request still open when the agent ends the turn, before the turn's end", async () => {
        const { calls, observer } = recorder();
        let release: (() => void) | undefined;
        const held: PermissionGate = {
            ask: async () =>
                await new Promise((resolve) => {
                    release = () => resolve({ outcome: "cancelled" });
                }),
            cancelRequest: () => false,
            cancelSession: () => release?.(),
        };
        const { agent, player, session } = await start(held, observer);
        const steps = readTranscript("cancel-with-permission");

        session.send("run it");
        await player.play(steps.slice(0, 3));
        await expect.poll(() => release !== undefined).toBe(true);
        // The agent finishes its prompt without the user ever answering.
        agent.say({ id: agent.written.find((frame) => frame.method === "session/prompt")?.id as number, result: { stopReason: "end_turn" } });
        await expect.poll(() => session.snapshot().status).toBe("idle");

        const names = calls.map(([name]) => name);

        expect(names.filter((name) => name === "permissionResolved")).toHaveLength(1);
        expect(names.indexOf("permissionResolved")).toBeLessThan(names.indexOf("turnEnded"));
    });

    it("holds back a value the user masked until it can be recognised, so it is never posted", async () => {
        const { calls, observer } = recorder();
        const secret = "hunter22";
        const { agent, player, session, steps } = await start(refuse, observer, {
            scrub: (text) => text.replaceAll(secret, "***"),
            secretLength: secret.length,
        });

        session.send("say hi");
        await player.play(steps.slice(4, 5));
        agent.say({
            method: "session/update",
            params: { sessionId: "sess_1", update: { content: { text: "token hunt", type: "text" }, sessionUpdate: "agent_message_chunk" } },
        });
        await expect.poll(() => session.snapshot().turns[0]?.text).toBe("token hunt");
        agent.say({
            method: "session/update",
            params: { sessionId: "sess_1", update: { content: { text: "er22 done", type: "text" }, sessionUpdate: "agent_message_chunk" } },
        });
        await expect.poll(() => session.snapshot().turns[0]?.text).toBe("token *** done");
        await player.play(steps.slice(-1));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        const posted = calls.filter(([name]) => name === "text").map((call) => call[2] as string);

        expect(posted.join("")).toBe("token *** done");
        expect(posted.some((delta) => delta.includes("hunt"))).toBe(false);
    });

    it("ends the turn as failed, with why, when the agent goes away mid-turn", async () => {
        const { calls, observer } = recorder();
        const { agent, player, session, steps } = await start(refuse, observer);

        session.send("say hi");
        await player.play(steps.slice(4, 5));
        agent.end();
        await expect.poll(() => session.snapshot().status).toBe("ended");

        const ended = calls.find(([name]) => name === "turnEnded") ?? [];

        expect(ended[2]).toBe("failed");
        expect(typeof ended[3]).toBe("string");
    });
});

describe("a session and turns the backend sent", () => {
    it("goes by the id the backend made, and says which thread it is", async () => {
        const { calls, observer } = recorder();
        const { session } = await start(refuse, observer, undefined, { sessionId: "backend-session", threadId: "thread-1" });

        expect(session.id).toBe("backend-session");
        expect(calls).toEqual([["sessionOpened", OPENED, "thread-1"]]);
    });

    it("runs a prompt under the turn id it was sent with, received before it starts", async () => {
        const { calls, observer } = recorder();
        const { player, session, steps } = await start(refuse, observer);

        session.send("say hi", { origin: undefined, turnId: "turn-1" });
        await player.play(steps.slice(4));
        await expect.poll(() => session.snapshot().status).toBe("idle");

        expect(calls.filter(([name]) => ["turnEnded", "turnReceived", "turnStarted"].includes(name as string))).toEqual([
            ["turnReceived", "turn-1", "say hi"],
            ["turnStarted", "turn-1", "say hi", { carriesHandoff: false, typed: false }],
            ["turnEnded", "turn-1", "end_turn", undefined, { durationMs: expect.any(Number) }],
        ]);
        expect(session.snapshot().turns[0]?.id).toBe("turn-1");
    });

    it("tells the backend a queued prompt was received at once, and ends it when it is withdrawn", async () => {
        const { calls, observer } = recorder();
        const { player, session, steps } = await start(refuse, observer);

        session.send("say hi");
        await player.play(steps.slice(4, 5));
        expect(session.send("second", { origin: undefined, turnId: "turn-2" })).toEqual({ position: 1, status: "queued" });
        expect(calls.filter(([name]) => name === "turnReceived")).toEqual([["turnReceived", "turn-2", "second"]]);

        expect(session.cancelTurn("turn-2")).toBe(true);
        expect(session.summary().queued).toBe(0);
        expect(calls.at(-1)).toEqual(["turnEnded", "turn-2", "cancelled", undefined, { neverSent: true }]);
        // A turn that is not waiting and not running is not this session's to cancel.
        expect(session.cancelTurn("turn-2")).toBe(false);

        await player.play(steps.slice(5));
        await expect.poll(() => session.snapshot().status).toBe("idle");
    });

    it("ends every prompt the backend queued when the turn is stopped, so no stream waits on one", async () => {
        const { calls, observer } = recorder();
        const { player, session, steps } = await start(refuse, observer);

        session.send("say hi");
        await player.play(steps.slice(4, 5));
        session.send("second", { origin: undefined, turnId: "turn-2" });
        session.send("third", { origin: undefined, turnId: "turn-3" });
        session.cancel();

        const ended = calls.filter(([name]) => name === "turnEnded").map((call) => [call[1], call[2]]);

        expect(ended).toEqual([
            ["turn-2", "cancelled"],
            ["turn-3", "cancelled"],
        ]);
        expect(session.summary().queued).toBe(0);
    });

    it("ends them as failed, with why, when the agent goes away", async () => {
        const { calls, observer } = recorder();
        const { agent, player, session, steps } = await start(refuse, observer);

        session.send("say hi");
        await player.play(steps.slice(4, 5));
        session.send("second", { origin: undefined, turnId: "turn-2" });
        agent.end();
        await expect.poll(() => session.snapshot().status).toBe("ended");

        const waiting = calls.find(([name, turnId]) => name === "turnEnded" && turnId === "turn-2") ?? [];

        expect(waiting[2]).toBe("failed");
        expect(typeof waiting[3]).toBe("string");
    });
});

describe("a command list the agent sends before its session answers", () => {
    it("is kept bounded, so a list whose raw size is over the early budget still reaches the menu", async () => {
        const reported: { availableCommands?: { description: string; hint?: string; name: string }[] }[] = [];
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: refuse,
            hostInfo: HOST_INFO,
            observer: {
                ...recorder().observer,
                sessionState: (_id, patch) => {
                    reported.push(patch);
                },
            },
            onChange: () => {},
            process: agent.process,
        });
        const started = session.start();

        await expect.poll(() => agent.written.some((frame) => frame.method === "initialize")).toBe(true);
        const initialize = agent.written.find((frame) => frame.method === "initialize");

        agent.say({ id: initialize?.id, result: { agentCapabilities: {}, protocolVersion: 1 } });
        await expect.poll(() => agent.written.some((frame) => frame.method === "session/new")).toBe(true);

        // A hundred commands with 4000-character descriptions and hints: about 800 KB raw, and about 60 KB once bounded.
        const long = "x".repeat(4000);
        const commands = Array.from({ length: 100 }, (_, index) => {
            return { description: long, input: { hint: long }, name: `command-${index}` };
        });

        agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { availableCommands: commands, sessionUpdate: "available_commands_update" } } });

        const opened = agent.written.find((frame) => frame.method === "session/new");

        agent.say({ id: opened?.id, result: { sessionId: "sess_1" } });
        await started;

        const [first] = reported;

        expect(first?.availableCommands).toHaveLength(100);
        expect(first?.availableCommands?.[0]).toEqual({ description: "x".repeat(300), hint: "x".repeat(200), name: "command-0" });
    });
});

describe("a usage report the agent sends before its session answers", () => {
    it("reaches the meter once the session has opened, rather than being dropped", async () => {
        const reported: { usage?: unknown }[] = [];
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: refuse,
            hostInfo: HOST_INFO,
            observer: {
                ...recorder().observer,
                sessionState: (_id, patch) => {
                    reported.push(patch);
                },
            },
            onChange: () => {},
            process: agent.process,
        });
        const started = session.start();

        await expect.poll(() => agent.written.some((frame) => frame.method === "initialize")).toBe(true);
        const initialize = agent.written.find((frame) => frame.method === "initialize");

        agent.say({ id: initialize?.id, result: { agentCapabilities: {}, protocolVersion: 1 } });
        await expect.poll(() => agent.written.some((frame) => frame.method === "session/new")).toBe(true);

        agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { sessionUpdate: "usage_update", size: 200_000, used: 12_345 } } });

        const opened = agent.written.find((frame) => frame.method === "session/new");

        agent.say({ id: opened?.id, result: { sessionId: "sess_1" } });
        await started;

        expect(reported).toContainEqual({ usage: expect.objectContaining({ used: 12_345 }) });
    });

    describe("an estimate of the cost", () => {
        const usageUpdate = (cost?: object) => {
            return { method: "session/update", params: { sessionId: "sess_1", update: { sessionUpdate: "usage_update", size: 200_000, used: 1000, ...cost && { cost } } } };
        };
        const OWN = { amount: 0.42, currency: "USD" };
        const ANSWER = { _meta: { quota: { model_usage: [{ model: "gpt-a", token_count: { inputTokens: 10, outputTokens: 5 } }] } }, stopReason: "end_turn" };

        /** A session of an agent that says what a prompt took, up to its answer. `before` is what it says while the prompt runs. */
        const answered = async (before: Record<string, unknown>[], estimate: (agent: ReturnType<typeof memoryAgent>) => number | undefined) => {
            const reported: unknown[] = [];
            const agent = memoryAgent();
            const estimateCost = vi.fn(async () => estimate(agent));
            const session = new AgentSession({
                agentKey: "codex",
                agentLabel: "Codex",
                appVersion: "9.9.9",
                estimateCost,
                folder: "/work",
                gate: refuse,
                hostInfo: HOST_INFO,
                observer: {
                    ...recorder().observer,
                    sessionState: (_id, patch) => {
                        reported.push(patch);
                    },
                },
                onChange: () => {},
                process: agent.process,
            });
            const started = session.start();
            const answer = async (method: string, result: unknown): Promise<void> => {
                await expect.poll(() => agent.written.some((frame) => frame.method === method)).toBe(true);
                agent.say({ id: agent.written.find((frame) => frame.method === method)?.id, result });
            };

            await answer("initialize", { agentCapabilities: {}, protocolVersion: 1 });
            await answer("session/new", { sessionId: "sess_1" });
            await started;

            session.send("say hi");
            await expect.poll(() => agent.written.some((frame) => frame.method === "session/prompt")).toBe(true);

            for (const frame of before) {
                agent.say(frame);
            }

            await answer("session/prompt", ANSWER);
            await expect.poll(() => session.snapshot().status).toBe("idle");

            return { agent, estimateCost, reported, session };
        };

        it("goes out with the last usage report of an agent that names no cost", async () => {
            const { reported } = await answered([usageUpdate()], () => 0.25);

            expect(reported.at(-1)).toEqual({ usage: { cost: { amount: 0.25, currency: "USD", estimated: true }, size: 200_000, used: 1000 } });
        });

        it("that cannot be made ends nothing and shows nothing", async () => {
            const { estimateCost, reported, session } = await answered([usageUpdate()], () => {
                throw new Error("no prices");
            });

            expect(estimateCost).toHaveBeenCalledOnce();
            expect(reported).toEqual([{ usage: { size: 200_000, used: 1000 } }]);
            expect(session.snapshot().status).toBe("idle");
        });

        it("is not made for an agent that names its cost", async () => {
            const { estimateCost, reported } = await answered([usageUpdate(OWN)], () => 0.25);

            expect(estimateCost).not.toHaveBeenCalled();
            expect(reported).toEqual([{ usage: { cost: OWN, size: 200_000, used: 1000 } }]);
        });

        it("counts a prompt that was answered before any usage report, so the next sum is whole", async () => {
            const { estimateCost, reported } = await answered([], () => 0.25);

            expect(estimateCost).toHaveBeenCalledExactlyOnceWith({ loaded: false, nativeSessionId: "sess_1" }, [expect.objectContaining({ input: 10, model: "gpt-a", output: 5 })]);
            expect(reported).toEqual([]);
        });

        it.each([
            ["fails after it took something", { error: { code: -32_603, message: "stream failed" } }, undefined, usageUpdate()],
            [
                "fails after the agent wrote, with no usage report",
                { error: { code: -32_603, message: "stream failed" } },
                undefined,
                { method: "session/update", params: { sessionId: "sess_1", update: { content: { text: "Hm", type: "text" }, sessionUpdate: "agent_message_chunk" } } },
            ],
            ["ran on a model without a price", { result: ANSWER }, expect.any(Array), usageUpdate()],
        ])("is taken back when the next prompt %s", async (_why, outcome, counted, said) => {
            const amounts = [0.25, undefined];
            const { agent, estimateCost, reported, session } = await answered([usageUpdate()], () => amounts.shift());

            session.send("again");
            await expect.poll(() => agent.written.filter((frame) => frame.method === "session/prompt")).toHaveLength(2);
            agent.say(said);
            agent.say({ id: agent.written.findLast((frame) => frame.method === "session/prompt")?.id, ...outcome });

            await expect.poll(() => reported.at(-1)).toEqual({ usage: { noEstimate: true, size: 200_000, used: 1000 } });
            expect(estimateCost).toHaveBeenLastCalledWith({ loaded: false, nativeSessionId: "sess_1" }, counted);
        });

        it("stands when the next prompt is refused before it took anything", async () => {
            const { agent, estimateCost, session } = await answered([usageUpdate()], () => 0.25);

            session.send("again");
            await expect.poll(() => agent.written.filter((frame) => frame.method === "session/prompt")).toHaveLength(2);
            agent.say({ error: { code: -32_603, message: "refused" }, id: agent.written.findLast((frame) => frame.method === "session/prompt")?.id });
            await expect.poll(() => session.snapshot().status).toBe("idle");

            expect(estimateCost).toHaveBeenCalledOnce();
        });

        it("gives way to the agent's own cost that arrives while it is worked out", async () => {
            const { reported } = await answered([usageUpdate()], (agent) => {
                agent.say(usageUpdate(OWN));

                return 0.25;
            });

            await expect.poll(() => reported.at(-1)).toEqual({ usage: { cost: OWN, size: 200_000, used: 1000 } });
        });
    });

    it("keeps the valid report when a malformed one follows it before the answer", async () => {
        const reported: { usage?: unknown }[] = [];
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: refuse,
            hostInfo: HOST_INFO,
            observer: {
                ...recorder().observer,
                sessionState: (_id, patch) => {
                    reported.push(patch);
                },
            },
            onChange: () => {},
            process: agent.process,
        });
        const started = session.start();

        await expect.poll(() => agent.written.some((frame) => frame.method === "initialize")).toBe(true);
        agent.say({ id: agent.written.find((frame) => frame.method === "initialize")?.id, result: { agentCapabilities: {}, protocolVersion: 1 } });
        await expect.poll(() => agent.written.some((frame) => frame.method === "session/new")).toBe(true);

        agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { sessionUpdate: "usage_update", size: 200_000, used: 12_345 } } });
        agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { sessionUpdate: "usage_update", size: 200_000, used: "lots" } } });

        agent.say({ id: agent.written.find((frame) => frame.method === "session/new")?.id, result: { sessionId: "sess_1" } });
        await started;

        expect(reported).toEqual([{ usage: { size: 200_000, used: 12_345 } }]);
    });

    it("does not give a fresh session the options an update for another session carries", async () => {
        const reported: { configOptions?: unknown }[] = [];
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: refuse,
            hostInfo: HOST_INFO,
            observer: {
                ...recorder().observer,
                sessionState: (_id, patch) => {
                    reported.push(patch);
                },
            },
            onChange: () => {},
            process: agent.process,
        });
        const started = session.start();

        await expect.poll(() => agent.written.some((frame) => frame.method === "initialize")).toBe(true);
        agent.say({ id: agent.written.find((frame) => frame.method === "initialize")?.id, result: { agentCapabilities: {}, protocolVersion: 1 } });
        await expect.poll(() => agent.written.some((frame) => frame.method === "session/new")).toBe(true);

        // The session's id is not known until session/new answers: an update naming another session is not this one's options.
        agent.say({
            method: "session/update",
            params: {
                sessionId: "sess_other",
                update: {
                    configOptions: [{ category: "model", currentValue: "deep", id: "model", name: "Model", options: [{ name: "Deep", value: "deep" }], type: "select" }],
                    sessionUpdate: "config_option_update",
                },
            },
        });

        agent.say({ id: agent.written.find((frame) => frame.method === "session/new")?.id, result: { sessionId: "sess_1" } });
        await started;

        expect(reported.filter((patch) => patch.configOptions !== undefined)).toEqual([]);
    });

    it("bounds what a chatty agent makes a fresh session keep before its answer, and still applies the latest option and usage", async () => {
        const reported: { configOptions?: unknown; usage?: unknown }[] = [];
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: refuse,
            hostInfo: HOST_INFO,
            observer: {
                ...recorder().observer,
                sessionState: (_id, patch) => {
                    reported.push(patch);
                },
            },
            onChange: () => {},
            process: agent.process,
        });
        const started = session.start();

        await expect.poll(() => agent.written.some((frame) => frame.method === "initialize")).toBe(true);
        agent.say({ id: agent.written.find((frame) => frame.method === "initialize")?.id, result: { agentCapabilities: {}, protocolVersion: 1 } });
        await expect.poll(() => agent.written.some((frame) => frame.method === "session/new")).toBe(true);

        const option = (value: number) => {
            return {
                category: "model",
                currentValue: `v${String(value)}`,
                id: "model",
                name: "Model",
                options: [{ name: "V", value: `v${String(value)}` }],
                type: "select",
            };
        };
        const update = (sessionId: string, fields: Record<string, unknown>) => {
            return { method: "session/update", params: { sessionId, update: fields } };
        };
        const COUNT = 1000;

        for (let index = 0; index < COUNT; index += 1) {
            // Other sessions' options and chatter that startup has no use for arrive between the answering session's reports.
            agent.say(update(`other-${String(index % 500)}`, { configOptions: [option(index)], sessionUpdate: "config_option_update" }));
            agent.say(update("sess_1", { content: { text: "hi", type: "text" }, sessionUpdate: "agent_message_chunk" }));
            agent.say(update("sess_1", { sessionUpdate: "usage_update", size: 200_000, used: index }));
            agent.say(update("sess_1", { configOptions: [option(index)], sessionUpdate: "config_option_update" }));
        }

        // Only the latest option list and the latest usage report of the answering session are kept, and few sessions in all.
        const retained = (session as unknown as { startupReads: Map<string, unknown[]> }).startupReads;

        await expect.poll(() => retained.get("sess_1")?.length).toBe(2);
        expect(retained.size).toBeLessThanOrEqual(4);
        let entries = 0;

        for (const reads of retained.values()) {
            entries += reads.length;
        }

        expect(entries).toBeLessThanOrEqual(4 * 3);

        agent.say({ id: agent.written.find((frame) => frame.method === "session/new")?.id, result: { sessionId: "sess_1" } });
        await started;

        expect(reported.find((patch) => patch.configOptions !== undefined)?.configOptions).toEqual([expect.objectContaining({ currentValue: `v${String(COUNT - 1)}` })]);
        let usage: unknown;

        for (const patch of reported) {
            if (patch.usage !== undefined) {
                usage = patch.usage;
            }
        }

        expect(usage).toEqual({ size: 200_000, used: COUNT - 1 });
    });

    it("keeps the cost of a usage report the agent sent before its answer when a later usage report leaves it out", async () => {
        const reported: { usage?: unknown }[] = [];
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: refuse,
            hostInfo: HOST_INFO,
            observer: {
                ...recorder().observer,
                sessionState: (_id, patch) => {
                    reported.push(patch);
                },
            },
            onChange: () => {},
            process: agent.process,
        });
        const started = session.start();

        await expect.poll(() => agent.written.some((frame) => frame.method === "initialize")).toBe(true);
        agent.say({ id: agent.written.find((frame) => frame.method === "initialize")?.id, result: { agentCapabilities: {}, protocolVersion: 1 } });
        await expect.poll(() => agent.written.some((frame) => frame.method === "session/new")).toBe(true);

        const cost = { amount: 0.42, currency: "USD" };

        agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { cost, sessionUpdate: "usage_update", size: 200_000, used: 1000 } } });
        agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { sessionUpdate: "usage_update", size: 200_000, used: 2000 } } });

        agent.say({ id: agent.written.find((frame) => frame.method === "session/new")?.id, result: { sessionId: "sess_1" } });
        await started;

        // The cost is cumulative: the report that left it out keeps the cost reported before it.
        let usage: unknown;

        for (const patch of reported) {
            if (patch.usage !== undefined) {
                usage = patch.usage;
            }
        }

        expect(usage).toEqual({ cost, size: 200_000, used: 2000 });
    });

    it("does not send the legacy model again once the agent has reported options and cleared them", async () => {
        const reported: { configOptions?: unknown; models?: unknown }[] = [];
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: refuse,
            hostInfo: HOST_INFO,
            observer: {
                ...recorder().observer,
                sessionState: (_id, patch) => {
                    reported.push(patch);
                },
            },
            onChange: () => {},
            process: agent.process,
        });
        const started = session.start();

        await expect.poll(() => agent.written.some((frame) => frame.method === "initialize")).toBe(true);
        agent.say({ id: agent.written.find((frame) => frame.method === "initialize")?.id, result: { agentCapabilities: {}, protocolVersion: 1 } });
        await expect.poll(() => agent.written.some((frame) => frame.method === "session/new")).toBe(true);

        const option = (current: string) => {
            return {
                category: "model",
                currentValue: current,
                id: "model",
                name: "Model",
                options: [
                    { name: "Fast", value: "fast" },
                    { name: "Deep", value: "deep" },
                ],
                type: "select",
            };
        };

        // Both formats at the start: the legacy model is the one the agent had before it changed its model through an option.
        agent.say({
            id: agent.written.find((frame) => frame.method === "session/new")?.id,
            result: {
                configOptions: [option("fast")],
                models: { availableModels: [{ modelId: "fast", name: "Fast" }], currentModelId: "fast" },
                sessionId: "sess_1",
            },
        });
        await started;

        agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { configOptions: [option("deep")], sessionUpdate: "config_option_update" } } });
        agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { configOptions: [], sessionUpdate: "config_option_update" } } });

        await expect.poll(() => reported.at(-1)?.configOptions).toEqual([]);
        // The legacy model is not sent again: what the agent has now is no options, not the model it had before its change.
        expect(reported.at(-1)).not.toHaveProperty("models");
    });

    it("keeps nothing of the updates a session sent before its answer when the session fails to open", async () => {
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: refuse,
            hostInfo: HOST_INFO,
            observer: recorder().observer,
            onChange: () => {},
            process: agent.process,
        });
        const started = session.start();

        await expect.poll(() => agent.written.some((frame) => frame.method === "initialize")).toBe(true);
        agent.say({ id: agent.written.find((frame) => frame.method === "initialize")?.id, result: { agentCapabilities: {}, protocolVersion: 1 } });
        await expect.poll(() => agent.written.some((frame) => frame.method === "session/new")).toBe(true);

        agent.say({
            method: "session/update",
            params: { sessionId: "sess_1", update: { configOptions: [{ category: "model", currentValue: "a", id: "model", name: "Model", options: [{ name: "A", value: "a" }], type: "select" }], sessionUpdate: "config_option_update" } },
        });
        await expect.poll(() => (session as unknown as { startupReads: Map<string, unknown[]> }).startupReads.size).toBe(1);

        agent.say({ error: { code: -32_000, message: "no session" }, id: agent.written.find((frame) => frame.method === "session/new")?.id });
        await expect(started).rejects.toThrow("the agent needs you to sign in first. Sign in with the agent's own login");

        expect((session as unknown as { startupReads: Map<string, unknown[]> }).startupReads.size).toBe(0);
    });
});

describe("a change asked for from the web or the phone", () => {
    it("refuses a mode, whichever way it is named, and never sends it to the agent", async () => {
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: refuse,
            hostInfo: HOST_INFO,
            observer: recorder().observer,
            onChange: () => {},
            process: agent.process,
        });

        // The legacy mode state (no option id) is a mode, refused before the session's own checks.
        await expect(session.setRemoteOption(undefined, "code")).rejects.toThrow("a mode is changed on the computer");
        expect(agent.written).toEqual([]);
    });

    it("refuses an option filed under no category, and an id the legacy mode state lists, as a mode", async () => {
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: refuse,
            hostInfo: HOST_INFO,
            observer: recorder().observer,
            onChange: () => {},
            process: agent.process,
        });
        const offered = session as unknown as { offered: unknown };

        offered.offered = { configOptions: [{ choices: [{ name: "High", value: "high" }], currentValue: "high", id: "effort", name: "Effort" }] };
        await expect(session.setRemoteOption("effort", "low")).rejects.toThrow("a mode is changed on the computer");

        offered.offered = { modes: { available: [{ id: "code", name: "Code" }], current: "ask" } };
        await expect(session.setRemoteOption("code", "low")).rejects.toThrow("a mode is changed on the computer");

        expect(agent.written).toEqual([]);
    });
});

describe("a running call's output", () => {
    it("never shows the start of a configured value its text ends with, and shows the masked result once it completes", async () => {
        const { calls, observer } = recorder();
        const agent = memoryAgent();
        const session = new AgentSession({
            agentKey: "example",
            agentLabel: "Example",
            appVersion: "9.9.9",
            folder: "/work",
            gate: refuse,
            hostInfo: HOST_INFO,
            observer,
            onChange: () => {},
            process: { ...agent.process, scrub: (text: string) => text.replaceAll("TOKEN-123", "***"), secretLength: 9 },
        });
        const written = async (method: string): Promise<Record<string, unknown>> => {
            await expect.poll(() => agent.written.some((frame) => frame.method === method)).toBe(true);

            return agent.written.find((frame) => frame.method === method) ?? {};
        };
        const reports = () => calls.filter(([name]) => name === "tool").map((call) => call[2] as { output?: string; status: string });
        const update = (status: string, text: string) => {
            agent.say({
                method: "session/update",
                params: {
                    sessionId: "sess_1",
                    update: { content: [{ content: { text, type: "text" }, type: "content" }], kind: "execute", sessionUpdate: "tool_call", status, title: "Build", toolCallId: "call_1" },
                },
            });
        };

        const started = session.start();
        const initialize = await written("initialize");

        agent.say({ id: initialize.id, result: { agentCapabilities: {}, protocolVersion: 1 } });

        const opened = await written("session/new");

        agent.say({ id: opened.id, result: { sessionId: "sess_1" } });
        await started;

        session.send("build it");
        await written("session/prompt");

        // The command's output so far ends in the first part of the value; the next update completes it.
        update("in_progress", "building TOKEN-");
        await expect.poll(() => reports().some((report) => report.output !== undefined)).toBe(true);
        expect(reports().filter((report) => report.output !== undefined)).toEqual([expect.objectContaining({ output: "buildin", status: "in_progress" })]);

        update("completed", "building TOKEN-123 done");
        await expect.poll(() => reports().some((report) => report.status === "completed")).toBe(true);
        expect(reports().at(-1)).toMatchObject({ output: "building *** done", status: "completed" });
    });
});

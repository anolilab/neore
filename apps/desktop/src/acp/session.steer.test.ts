/**
 * Words sent into a running turn of Neore's own agent (`neore/steer`): offered only for the core's first-party agent that said in its handshake it takes
 * them (its `s11` arm), on this computer, while a turn of the person's runs that the agent has its prompt of; and what the agent answers decides what
 * becomes of them: taken, sent as an ordinary prompt, dropped with the rest of the queue by a Stop, or lost with the agent.
 */
import { describe, expect, it, vi } from "vitest";

import { reportFromHandshake } from "./capabilities";
import type { ServerCaller } from "./connected-servers";
import type { HostSessionInfo, SessionObserver } from "./ingest";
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

const frameFor = async (agent: MemoryAgent, method: string, nth = 1): Promise<Record<string, unknown>> => {
    await expect.poll(() => agent.written.filter((frame) => frame.method === method).length).toBeGreaterThanOrEqual(nth);

    return agent.written.filter((frame) => frame.method === method)[nth - 1] ?? {};
};

interface Opening {
    /** Told what the session gives its MCP servers (`connected-servers.ts`). */
    caller?: (caller: ServerCaller) => void;
    firstParty?: boolean;
    folderIsRemote?: boolean;
    heldForMove?: () => boolean;
    /** A value the session masks in the reply as it streams (`process.scrub`, `secretLength`). */
    mask?: string;
    meta?: Record<string, unknown>;
}

const OFFERING: Opening = { firstParty: true, meta: { "neore/steer": true } };

const open = async (opening: Opening = OFFERING) => {
    const agent = memoryAgent();
    const opened: HostSessionInfo[] = [];
    const steered: unknown[][] = [];
    /** What the observer was told of the reply, in order: its text as it went out, and where the agent took the person's words. */
    const told: string[] = [];
    const observer = {
        permissionRequested: () => {},
        permissionResolved: () => {},
        sessionEnded: () => {},
        sessionOpened: (_id: string, info: HostSessionInfo) => {
            opened.push(info);
        },
        sessionState: () => {},
        steerApplied: (...args: unknown[]) => {
            steered.push(args);
            told.push("|steer|");
        },
        text: (_id: string, _turn: string, delta: string) => {
            told.push(delta);
        },
        thought: () => {},
        tool: () => {},
        turnEnded: () => {},
        turnStarted: () => {},
    } as SessionObserver;
    const session = new AgentSession({
        agentKey: "neore",
        agentLabel: "Neore",
        appVersion: "9.9.9",
        connectedServers: {
            close: () => {},
            open: async (_id, caller) => {
                opening.caller?.(caller);

                return [];
            },
        },
        folder: "/work",
        gate,
        hostInfo: { agentKey: "neore", agentLabel: "Neore", folderId: "f1", folderLabel: "work" },
        observer,
        onChange: () => {},
        process: opening.mask === undefined ? agent.process : { ...agent.process, scrub: (value: string) => value.replaceAll(opening.mask as string, "***"), secretLength: opening.mask.length },
        ...opening.firstParty === true && { firstParty: true },
        ...opening.folderIsRemote === true && { folderIsRemote: true },
        ...opening.heldForMove !== undefined && { heldForMove: opening.heldForMove },
    });
    const started = session.start();
    const initialize = await frameFor(agent, "initialize");

    agent.say({ id: initialize.id, result: { agentCapabilities: {}, protocolVersion: 1, ...opening.meta !== undefined && { _meta: opening.meta } } });

    const created = await frameFor(agent, "session/new");

    agent.say({ id: created.id, result: { modes: { availableModes: [{ id: "default", name: "Default" }], currentModeId: "default" }, sessionId: "sess_1" } });
    await started;

    return { agent, opened, session, steered, told };
};

/** A session with a turn running: its prompt has gone to the agent. */
const running = async (opening?: Opening) => {
    const { agent, session } = await open(opening);

    session.send("go right");

    const prompt = await frameFor(agent, "session/prompt");

    return { agent, prompt, session };
};

const steerFrames = (agent: MemoryAgent) => agent.written.filter((frame) => frame.method === "neore/steer");

describe("who may steer", () => {
    it("is only Neore's own agent, on this computer, that said it takes words", async () => {
        const full = await open();
        const other = await open({ meta: { "neore/steer": true } });
        const silent = await open({ firstParty: true });
        const server = await open({ firstParty: true, folderIsRemote: true, meta: { "neore/steer": true } });
        const wrong = await open({ firstParty: true, meta: { "neore/steer": "yes" } });

        expect(full.session.steerAdvertised).toBe(true);

        for (const { session } of [other, silent, server, wrong]) {
            expect(session.steerAdvertised).toBe(false);
        }

        // An agent that did not say so is sent a prompt, and nothing it does not have is asked of it.
        await Promise.all(
            [other, silent, server, wrong].map(async ({ agent, session }) => {
                session.send("first");
                await frameFor(agent, "session/prompt");
                await expect(session.steer("second")).resolves.toEqual({ position: 1, status: "queued" });
                expect(steerFrames(agent)).toHaveLength(0);
            }),
        );
    });

    it("is only while a turn of the person's runs, and not once a Stop is under way", async () => {
        const { agent, session } = await open();

        expect(session.steerControl).toBe(false);
        expect(session.summary()).not.toHaveProperty("steerControl");
        // No turn runs: the words are a prompt.
        await expect(session.steer("first")).resolves.toEqual({ status: "started" });

        await frameFor(agent, "session/prompt");
        expect(session.steerControl).toBe(true);
        expect(session.summary()).toMatchObject({ steerControl: true });

        session.cancel();
        expect(session.steerControl).toBe(false);
        expect(session.summary()).not.toHaveProperty("steerControl");
        await expect(session.steer("too late")).resolves.toMatchObject({ status: "queued" });
        expect(steerFrames(agent)).toHaveLength(0);
    });
});

describe("words put into a run nobody is there for", () => {
    it("end the person's rules for it before the agent has them", async () => {
        const { agent, session } = await open();
        const end = vi.fn(() => {
            expect(steerFrames(agent)).toHaveLength(0);
        });

        session.send("run", {
            origin: {
                kind: "unattended",
                leaves: () => undefined,
                name: "Nightly",
                project: async () => "same",
                refusal: () => undefined,
                rules: { allows: async () => undefined, counts: () => undefined, end, prepare: async () => {}, stands: () => true },
                source: "schedule",
            },
            turnId: "t1",
        });
        await frameFor(agent, "session/prompt");
        expect(end).not.toHaveBeenCalled();

        void session.steer("go left instead");
        await frameFor(agent, "neore/steer");
        expect(end).toHaveBeenCalledOnce();
    });
});

describe("the turn words went into", () => {
    it("is vouched for no more as begun by the person's own words alone: nobody said whose these are", async () => {
        let caller: ServerCaller | undefined;
        const { agent, session } = await running({
            ...OFFERING,
            caller: (given) => {
                caller = given;
            },
        });

        expect(caller?.ownWordsTurnId({})).toBe(session.snapshot().turns.at(-1)?.id);

        const steering = session.steer("and left");

        // From before the agent answers: it may act on them by then.
        expect(caller?.ownWordsTurnId({})).toBeUndefined();

        const request = await frameFor(agent, "neore/steer");

        agent.say({ id: request.id, result: { applied: true, steerId: "steer-1" } });
        await steering;
        expect(caller?.ownWordsTurnId({})).toBeUndefined();
    });
});

describe("what the agent answers", () => {
    it("asks for the agent's own session with an id of its own, and has the words applied", async () => {
        const { agent, session } = await running();
        const steering = session.steer("go left instead");
        const request = await frameFor(agent, "neore/steer");

        expect(request.params).toEqual({ sessionId: "sess_1", steerId: "steer-1", text: "go left instead" });

        agent.say({ id: request.id, result: { applied: true, steerId: "steer-1" } });

        await expect(steering).resolves.toEqual({ status: "applied" });
        // Applied is not a prompt: nothing waits, nothing was sent as one.
        expect(session.snapshot().queued).toEqual([]);
        expect(agent.written.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
    });

    it.each(["no_turn", "full", "turn_ended"])("sends the words as a prompt when the agent hands them back (%s)", async (reason) => {
        const { agent, prompt, session } = await running();
        const steering = session.steer("go left instead");
        const request = await frameFor(agent, "neore/steer");

        agent.say({ id: request.id, result: { applied: false, reason, steerId: "steer-1" } });

        // The turn is still running, so they wait behind it, as a prompt typed now does.
        await expect(steering).resolves.toEqual({ position: 1, status: "queued" });
        expect(session.snapshot().queued).toEqual(["go left instead"]);

        agent.say({ id: prompt.id, result: { stopReason: "end_turn" } });
        await expect.poll(() => agent.written.filter((frame) => frame.method === "session/prompt").length).toBe(2);
        expect(agent.written.filter((frame) => frame.method === "session/prompt")[1]).toMatchObject({ params: { prompt: [{ text: "go left instead", type: "text" }] } });
    });

    it("tells the turn that waits the words it carries when they come back, like any queued prompt", async () => {
        const { agent, prompt, session } = await running();
        const told: (string | undefined)[] = [];
        const steering = session.steer("go left", {
            onTurn: (turnId) => {
                told.push(turnId);
            },
            origin: undefined,
            turnId: "turn-2",
        });
        const request = await frameFor(agent, "neore/steer");

        agent.say({ id: request.id, result: { applied: false, reason: "turn_ended", steerId: "steer-1" } });
        await steering;
        agent.say({ id: prompt.id, result: { stopReason: "end_turn" } });
        await expect.poll(() => told).toHaveLength(1);
        expect(told[0]).toBe("turn-2");
    });

    it("drops the words a Stop handed back, with the rest of the queue", async () => {
        const { agent, prompt, session } = await running();
        const steering = session.steer("go left");
        const request = await frameFor(agent, "neore/steer");

        session.cancel();
        agent.say({ id: request.id, result: { applied: false, reason: "cancelled", steerId: "steer-1" } });

        await expect(steering).resolves.toEqual({ status: "dropped" });
        expect(session.snapshot().queued).toEqual([]);

        agent.say({ id: prompt.id, result: { stopReason: "cancelled" } });
        await expect.poll(() => session.snapshot().status).toBe("idle");
        expect(agent.written.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
    });

    it("drops the words when a Stop came after they were sent, even if the agent had already ended the turn", async () => {
        const { agent, prompt, session } = await running();
        const steering = session.steer("go left");
        const request = await frameFor(agent, "neore/steer");

        session.cancel();
        agent.say({ id: request.id, result: { applied: false, reason: "no_turn", steerId: "steer-1" } });

        await expect(steering).resolves.toEqual({ status: "dropped" });

        agent.say({ id: prompt.id, result: { stopReason: "cancelled" } });
        await expect.poll(() => session.snapshot().status).toBe("idle");
        expect(agent.written.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
    });

    it("keeps the words with a queue that a stop keeps, and drops them with one it drops", async () => {
        const { agent, session } = await open();

        session.send("go right", { origin: undefined, turnId: "turn-1" });
        await frameFor(agent, "session/prompt");

        const steering = session.steer("go left");
        const request = await frameFor(agent, "neore/steer");

        // A worker's stop: what waits behind the turn is other runs' messages, and stays.
        session.cancelTurn("turn-1", { keepQueue: true });
        agent.say({ id: request.id, result: { applied: false, reason: "cancelled", steerId: "steer-1" } });

        await expect(steering).resolves.toEqual({ position: 1, status: "queued" });
    });

    it("drops the words when a Stop came before the agent said it has no such method", async () => {
        const { agent, session } = await running();
        const steering = session.steer("go left");
        const request = await frameFor(agent, "neore/steer");

        session.cancel();
        agent.say({ error: { code: -32_601, message: "method not found" }, id: request.id });

        await expect(steering).resolves.toEqual({ status: "dropped" });
        expect(session.snapshot().queued).toEqual([]);
    });

    it("judges words that start a turn at once as a prompt that waits is judged, and gives them back when a move holds the thread", async () => {
        const judged: string[] = [];
        const ended = await running();
        const steering = ended.session.steer("go left", {
            beforeRun: async () => {
                judged.push("judged");
            },
            origin: undefined,
        });
        const request = await frameFor(ended.agent, "neore/steer");

        // The turn ended first; the words then start a turn of their own, after the caller's judgement.
        ended.agent.say({ id: ended.prompt.id, result: { stopReason: "end_turn" } });
        await expect.poll(() => ended.session.snapshot().status).toBe("idle");
        ended.agent.say({ id: request.id, result: { applied: false, reason: "turn_ended", steerId: "steer-1" } });

        await expect(steering).resolves.toEqual({ status: "started" });
        expect(judged).toEqual(["judged"]);

        const held = await running({ firstParty: true, heldForMove: () => true, meta: { "neore/steer": true } });
        const heldSteer = held.session.steer("go left");
        const heldRequest = await frameFor(held.agent, "neore/steer");

        held.agent.say({ id: held.prompt.id, result: { stopReason: "end_turn" } });
        await expect.poll(() => held.session.snapshot().status).toBe("idle");
        held.agent.say({ id: heldRequest.id, result: { applied: false, reason: "turn_ended", steerId: "steer-1" } });

        await expect(heldSteer).rejects.toThrow("being moved");
        expect(held.agent.written.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
    });

    it("are judged again, behind the prompt that began while the caller judged them, and refused when a move took the thread meanwhile", async () => {
        // Case a: the caller's judgement is still open when another prompt starts the turn that was free.
        const judged: string[] = [];
        let release: () => void = () => undefined;
        const open1 = await running();
        const steering = open1.session.steer("go left", {
            beforeRun: async () => {
                judged.push("judged");

                if (judged.length === 1) {
                    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
                    await new Promise<void>((resolve) => {
                        release = resolve;
                    });
                }
            },
            origin: undefined,
        });
        const request = await frameFor(open1.agent, "neore/steer");

        open1.agent.say({ id: open1.prompt.id, result: { stopReason: "end_turn" } });
        await expect.poll(() => open1.session.snapshot().status).toBe("idle");
        open1.agent.say({ id: request.id, result: { applied: false, reason: "turn_ended", steerId: "steer-1" } });
        await expect.poll(() => judged).toEqual(["judged"]);

        // Another prompt takes the session while the first judgement is open; the words then wait behind it.
        open1.session.send("typed meanwhile");
        release();

        await expect(steering).resolves.toEqual({ position: 1, status: "queued" });

        const second = await frameFor(open1.agent, "session/prompt", 2);

        open1.agent.say({ id: second.id, result: { stopReason: "end_turn" } });
        await expect.poll(() => judged).toEqual(["judged", "judged"]);

        // Case b: a move holds the session while the caller judges.
        let moving = false;
        const moved = await running({ firstParty: true, heldForMove: () => moving, meta: { "neore/steer": true } });
        const movedSteer = moved.session.steer("go left", {
            beforeRun: async () => {
                moving = true;
            },
            origin: undefined,
        });
        const movedRequest = await frameFor(moved.agent, "neore/steer");

        moved.agent.say({ id: moved.prompt.id, result: { stopReason: "end_turn" } });
        await expect.poll(() => moved.session.snapshot().status).toBe("idle");
        moved.agent.say({ id: movedRequest.id, result: { applied: false, reason: "turn_ended", steerId: "steer-1" } });

        await expect(movedSteer).rejects.toThrow("being moved");
        expect(moved.agent.written.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
    });

    it("has no time limit: a tool can run for minutes before the agent decides", async () => {
        const { agent, session } = await running();

        vi.useFakeTimers();

        try {
            let settled = false;
            const steering = (async () => {
                const result = await session.steer("go left");

                settled = true;

                return result;
            })();
            const request = await frameFor(agent, "neore/steer");

            // Far past any time limit a request could carry: the answer is still awaited.
            await vi.advanceTimersByTimeAsync(60 * 60_000);
            expect(settled).toBe(false);

            agent.say({ id: request.id, result: { applied: true, steerId: "steer-1" } });
            await expect(steering).resolves.toEqual({ status: "applied" });
        } finally {
            vi.useRealTimers();
        }
    });

    it("tells of an error of the agent's in the app's words, cut short without splitting an emoji, scrubbed and with no cause", async () => {
        const { agent, session } = await running();
        const steering = session.steer("go left");
        const request = await frameFor(agent, "neore/steer");

        // The emoji's two UTF-16 units straddle the 200-unit limit.
        agent.say({ error: { code: -32_602, message: `${"x".repeat(198)}\u{1F600} more` }, id: request.id });

        let error = new Error("it was not refused");

        try {
            await steering;
        } catch (error_) {
            error = error_ as Error;
        }

        expect(error.message).toBe(`${"x".repeat(198)}…`);
        expect(error.message.length).toBeLessThanOrEqual(200);
        expect(error.cause).toBeUndefined();
    });

    it("loses the words with the agent, and reads an answer it cannot read as not known", async () => {
        const gone = await running();
        const goneSteer = gone.session.steer("go left");

        await frameFor(gone.agent, "neore/steer");
        gone.agent.end();
        await expect(goneSteer).resolves.toEqual({ status: "lost" });

        const odd = await running();
        const oddSteer = odd.session.steer("go left");
        const request = await frameFor(odd.agent, "neore/steer");

        odd.agent.say({ id: request.id, result: { applied: true, steerId: "another" } });
        await expect(oddSteer).resolves.toEqual({ status: "lost" });
    });

    it("sends the words as a prompt when the agent turns out not to have the method, and stops asking", async () => {
        const { agent, session } = await running();
        const first = session.steer("go left");
        const request = await frameFor(agent, "neore/steer");

        agent.say({ error: { code: -32_601, message: "method not found" }, id: request.id });
        await expect(first).resolves.toEqual({ position: 1, status: "queued" });
        expect(session.steerAdvertised).toBe(false);

        await expect(session.steer("and again")).resolves.toEqual({ position: 2, status: "queued" });
        expect(steerFrames(agent)).toHaveLength(1);
    });

    it("says what the agent said when it refuses the request itself, scrubbed", async () => {
        const { agent, session } = await running();
        const steering = session.steer("go left");
        const request = await frameFor(agent, "neore/steer");

        agent.say({ error: { code: -32_602, message: "steerId is wrong" }, id: request.id });
        await expect(steering).rejects.toThrow("steerId is wrong");
        await expect(steering).rejects.not.toHaveProperty("cause");
        expect(session.snapshot().queued).toEqual([]);
    });
});

describe("words the backend names a turn for", () => {
    const runningAs = async (turnId: string) => {
        const { agent, session, steered } = await open();

        session.send("go right", { origin: undefined, turnId });

        return { agent, prompt: await frameFor(agent, "session/prompt"), session, steered };
    };

    it("stand in the turn they were taken into, quoted and said to be the person's own", async () => {
        const { agent, session } = await runningAs("turn-1");
        const steering = session.steer("go left\nnot right", { origin: undefined }, { expectTurnId: "turn-1", handBack: true });
        const request = await frameFor(agent, "neore/steer");

        agent.say({ id: request.id, result: { applied: true, steerId: "steer-1" } });

        await expect(steering).resolves.toEqual({ status: "applied" });
        expect(session.snapshot().turns[0]?.text).toContain("> **You added:**\n> go left\n> not right");
    });

    it("are told to the backend as an event of the turn, never written into the turn's text, when their call asked for the report", async () => {
        const { agent, session, steered } = await runningAs("turn-1");
        const steering = session.steer("go left", { origin: undefined }, { expectTurnId: "turn-1", handBack: true, report: { callId: "call-1" } });
        const request = await frameFor(agent, "neore/steer");

        agent.say({ id: request.id, result: { applied: true, steerId: "steer-1" } });

        await expect(steering).resolves.toEqual({ status: "applied" });
        expect(steered).toHaveLength(1);
        expect(steered[0]?.slice(1)).toEqual(["turn-1", "call-1", "go left"]);
        expect(session.snapshot().turns[0]?.text ?? "").not.toContain("go left");
        // The computer's own window shows them beside the reply, since the reply's text does not hold them.
        expect(session.snapshot().turns[0]?.added).toEqual(["go left"]);
    });

    it("are placed where the agent took them even while the end of the reply is held back to mask a value", async () => {
        const SECRET = "TOKEN-123456";
        const { agent, session, steered, told } = await open({ ...OFFERING, mask: SECRET });

        session.send("go right", { origin: undefined, turnId: "turn-1" });
        await frameFor(agent, "session/prompt");

        const say = (text: string) => agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { content: { text, type: "text" }, sessionUpdate: "agent_message_chunk" } } });

        // The agent is in the middle of writing a value when the words are taken: its start is held back, and so is the text before it.
        say(`on it, with ${SECRET.slice(0, 6)}`);

        const steering = session.steer("go left", { origin: undefined }, { expectTurnId: "turn-1", handBack: true, report: { callId: "call-1" } });
        const request = await frameFor(agent, "neore/steer");

        agent.say({ id: request.id, result: { applied: true, steerId: "steer-1" } });
        await expect(steering).resolves.toEqual({ status: "applied" });

        say(`${SECRET.slice(6)} and then the rest`);
        const prompt = await frameFor(agent, "session/prompt");

        agent.say({ id: prompt.id, result: { stopReason: "end_turn" } });
        await expect.poll(() => session.snapshot().status).toBe("idle");

        // The words stand after the value the agent was writing, never inside it, and the text on both sides is whole and masked.
        const at = told.indexOf("|steer|");

        expect(steered).toHaveLength(1);
        expect(told.slice(0, at).join("")).toBe("on it, with ***");
        expect(told.slice(at + 1).join("")).toBe(" and then the rest");
        expect(told.join("")).not.toContain("TOKEN");
    });

    it("are not told as an event when their call did not ask for it: an older backend gets the quote it knows", async () => {
        const { agent, session, steered } = await runningAs("turn-1");
        const steering = session.steer("go left", { origin: undefined }, { expectTurnId: "turn-1", handBack: true });
        const request = await frameFor(agent, "neore/steer");

        agent.say({ id: request.id, result: { applied: true, steerId: "steer-1" } });

        await expect(steering).resolves.toEqual({ status: "applied" });
        expect(steered).toEqual([]);
        expect(session.snapshot().turns[0]?.text).toContain("> **You added:**\n> go left");
    });

    it("are handed back, and not asked of the agent, when another turn runs than the one named or none can be steered", async () => {
        const { agent, session } = await runningAs("turn-1");

        await expect(session.steer("go left", { origin: undefined }, { expectTurnId: "turn-0", handBack: true })).resolves.toEqual({ status: "handed_back" });
        expect(steerFrames(agent)).toHaveLength(0);

        const idle = await open();

        await expect(idle.session.steer("go left", { origin: undefined }, { expectTurnId: "turn-1", handBack: true })).resolves.toEqual({ status: "handed_back" });
        expect(steerFrames(idle.agent)).toHaveLength(0);
        expect(idle.agent.written.some((frame) => frame.method === "session/prompt")).toBe(false);
    });

    it.each(["no_turn", "full", "turn_ended"])("are handed back to the caller, who sends them, when the agent returns them (%s)", async (reason) => {
        const { agent, session } = await runningAs("turn-1");
        const steering = session.steer("go left", { origin: undefined }, { expectTurnId: "turn-1", handBack: true });
        const request = await frameFor(agent, "neore/steer");

        agent.say({ id: request.id, result: { applied: false, reason, steerId: "steer-1" } });

        await expect(steering).resolves.toEqual({ status: "handed_back" });
        expect(session.snapshot().queued).toEqual([]);
    });

    it("are dropped, not handed back, for a turn a Stop ended, even once that turn is over", async () => {
        const { agent, prompt, session } = await runningAs("turn-1");

        session.cancel();
        agent.say({ id: prompt.id, result: { stopReason: "cancelled" } });
        await expect.poll(() => session.snapshot().status).toBe("idle");

        await expect(session.steer("go left", { origin: undefined }, { expectTurnId: "turn-1", handBack: true })).resolves.toEqual({ status: "dropped" });
        expect(steerFrames(agent)).toHaveLength(0);
    });

    it("are dropped for a turn a Stop named after it was over here, which the backend had not heard ended", async () => {
        const { agent, prompt, session } = await runningAs("turn-1");

        agent.say({ id: prompt.id, result: { stopReason: "end_turn" } });
        await expect.poll(() => session.snapshot().status).toBe("idle");

        // The turn ended here; the person's Stop for it arrives after.
        expect(session.cancelTurn("turn-1")).toBe(false);
        expect(session.wasStopped("turn-1")).toBe(true);
        await expect(session.steer("go left", { origin: undefined }, { expectTurnId: "turn-1", handBack: true })).resolves.toEqual({ status: "dropped" });

        // A turn no Stop named, over by now, hands the words back.
        await expect(session.steer("go left", { origin: undefined }, { expectTurnId: "turn-2", handBack: true })).resolves.toEqual({ status: "handed_back" });
        expect(steerFrames(agent)).toHaveLength(0);
    });

    it("are dropped for a turn a Stop withdrew while it still waited in the queue", async () => {
        const { agent, session } = await runningAs("turn-1");

        session.send("then this", { origin: undefined, turnId: "turn-2" });
        expect(session.cancelTurn("turn-2")).toBe(true);

        expect(session.wasStopped("turn-2")).toBe(true);
        await expect(session.steer("go left", { origin: undefined }, { expectTurnId: "turn-2", handBack: true })).resolves.toEqual({ status: "dropped" });
        expect(steerFrames(agent)).toHaveLength(0);
    });

    it("are dropped, not handed back, when a Stop came after they were sent", async () => {
        const { agent, session } = await runningAs("turn-1");
        const steering = session.steer("go left", { origin: undefined }, { expectTurnId: "turn-1", handBack: true });
        const request = await frameFor(agent, "neore/steer");

        session.cancel();
        agent.say({ id: request.id, result: { applied: false, reason: "no_turn", steerId: "steer-1" } });

        await expect(steering).resolves.toEqual({ status: "dropped" });
    });
});

describe("words that could not be sent", () => {
    it("are shown quoted in the turn that runs, so the person who sent them sees they were not sent", async () => {
        const { session } = await running();

        session.showUnsent("go left\nnot right");

        expect(session.snapshot().turns[0]?.text).toContain("> **Not sent:**\n> go left\n> not right");
    });

    it("cannot be read by the end-of-turn image scan as the agent's own", async () => {
        const { session } = await running();

        session.showUnsent("see ![x](secret.png)");

        expect(session.snapshot().turns[0]?.text).toContain(String.raw`see !\[x](secret.png)`);
        expect(session.snapshot().turns[0]?.text).not.toContain("![x]");
    });

    it("are shown nowhere when no turn of the person's runs", async () => {
        const { session } = await open();

        session.showUnsent("go left");

        expect(session.snapshot().turns).toEqual([]);
    });
});

describe("the capability report", () => {
    it("adds a steering follow-up only where it is true", () => {
        expect(reportFromHandshake({}, 1).groups.turns).toBeUndefined();
        expect(reportFromHandshake({}, 1, false).groups.turns).toBeUndefined();
        expect(reportFromHandshake({}, 1, true).groups.turns).toEqual({ followUp: { kind: "steer" } });
    });

    it("is made for a session that can be steered", async () => {
        const steered = await open();
        const plain = await open({ firstParty: true });

        expect(steered.opened[0]?.capabilities?.groups.turns).toEqual({ followUp: { kind: "steer" } });
        expect(plain.opened[0]?.capabilities?.groups.turns).toBeUndefined();
    });
});

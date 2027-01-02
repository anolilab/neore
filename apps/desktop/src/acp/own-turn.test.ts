/** What an agent does between two prompts: a turn of its own shows it, and asks the person as any turn does (`own-turn.ts`). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionObserver } from "./host-events";
import { isAct, MAX_KEPT_OWN_TURNS, MAX_OWN_TURN_MS, quietMs } from "./own-turn";
import type { PermissionGate, PermissionOutcome } from "./permission";
import type { QuestionGate } from "./question";
import { AgentSession } from "./session";
import { memoryAgent, readTranscript } from "./testing/harness";

const TIMES = { afterText: 1000, afterWork: 3000, whileWorking: 20_000 };
const GRACE_MS = 5000;

type SessionOptions = ConstructorParameters<typeof AgentSession>[0];

/** A gate the test answers: each request waits, and a cancel of the session's requests ends them as the core does. */
const heldGate = () => {
    const waiting: { answer: (outcome: PermissionOutcome) => void; requestId: string }[] = [];
    const cancelled = { count: 0 };
    const gate: PermissionGate = {
        ask: async (request) =>
            await new Promise((resolve) => {
                waiting.push({ answer: resolve, requestId: request.requestId ?? "" });
            }),
        cancelRequest: (_sessionId, requestId) => {
            const at = waiting.findIndex((request) => request.requestId === requestId);
            const [request] = at === -1 ? [] : waiting.splice(at, 1);

            request?.answer({ outcome: "cancelled" });
            cancelled.count += request === undefined ? 0 : 1;

            return request !== undefined;
        },
        cancelSession: () => {
            const open = [...waiting];

            waiting.length = 0;

            for (const request of open) {
                request.answer({ outcome: "cancelled" });
            }
        },
    };

    return { cancelled, gate, waiting };
};

const tick = async (ms = 0): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
};

const setup = async (options: Partial<SessionOptions> = {}) => {
    const agent = memoryAgent();
    const told: string[] = [];
    const lengths: (number | undefined)[] = [];
    const say = (event: string) => {
        told.push(event);
    };
    const { cancelled, gate, waiting } = heldGate();
    const observer: SessionObserver = {
        linkedServer: (_session, _turn, isWaiting) => say(`linked ${String(isWaiting)}`),
        ownTurnStarted: () => say("own turn"),
        permissionRequested: () => say("asked"),
        permissionResolved: (_session, _turn, _request, outcome) => say(`resolved ${outcome}`),
        questionRequested: () => say("question"),
        questionResolved: (_session, _turn, event) => say(`question ${event.outcome}`),
        sessionEnded: (_session, end) => say(`session ended ${end}`),
        sessionOpened: () => {},
        text: (_session, _turn, delta) => say(`text ${delta}`),
        thought: () => {},
        tool: (_session, _turn, tool) => say(`tool ${tool.id} ${tool.status}`),
        turnEnded: (_session, _turn, reason, _error, details) => {
            lengths.push(details?.durationMs);
            say(`end ${reason}`);
        },
        turnStarted: (_session, _turn, user) => say(`turn ${user}`),
    };
    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        cancelGraceMs: GRACE_MS,
        folder: "/work",
        gate,
        observer,
        onChange: () => {},
        ownTurnTimes: TIMES,
        process: agent.process,
        ...options,
    });
    const started = session.start();

    // `initialize`, then `session/new`, answered as the recorded agent answers them.
    const [initialized, opened] = readTranscript("handshake-and-prompt")
        .slice(0, 4)
        .flatMap((step) => ("in" in step ? [step.in] : []));

    await tick();
    agent.say({ ...initialized, id: agent.written.at(-1)?.id });
    await tick();
    agent.say({ ...opened, id: agent.written.at(-1)?.id });

    await started;

    const update = async (body: Record<string, unknown>) => {
        agent.say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_1", update: body } });
        await tick();
    };
    const speak = async (text: string) => {
        await update({ content: { text, type: "text" }, sessionUpdate: "agent_message_chunk" });
    };
    const request = async (id: number, method = "session/request_permission", params: Record<string, unknown> = {}) => {
        agent.say({
            id,
            jsonrpc: "2.0",
            method,
            params: {
                sessionId: "sess_1",
                ...(method === "session/request_permission" && {
                    options: [
                        { kind: "allow_once", name: "Allow", optionId: "allow" },
                        { kind: "reject_once", name: "Reject", optionId: "reject" },
                    ],
                    toolCall: { title: "Run it", toolCallId: `c${String(id)}` },
                }),
                ...params,
            },
        });
        await tick();
    };
    const answerOf = (id: number) => agent.written.find((frame) => frame.id === id && frame.method === undefined)?.result;
    /** Ends the prompt that is open. */
    const endPrompt = async () => {
        agent.say({ id: agent.written.findLast((frame) => frame.method === "session/prompt")?.id, jsonrpc: "2.0", result: { stopReason: "end_turn" } });
        await tick();
    };
    /** One whole turn of the person's, so the agent has something to go on with. */
    const firstTurn = async () => {
        session.send("go");
        await tick();
        await speak("working in the background");
        await endPrompt();
        told.length = 0;
    };

    return { agent, answerOf, cancelled, endPrompt, firstTurn, lengths, request, session, speak, told, update, waiting };
};

const statusOf = (session: AgentSession) => session.snapshot().status;

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["clearTimeout", "Date", "setTimeout"] });
});

afterEach(() => {
    vi.useRealTimers();
});

type Setup = Awaited<ReturnType<typeof setup>>;

describe("isAct", () => {
    it("is what the agent says or does, not its state, a blank or a report of a known call", () => {
        const chunk = (text: string) => {
            return { content: { text, type: "text" }, sessionUpdate: "agent_message_chunk" };
        };

        expect(isAct(chunk("done"), false)).toBe(true);
        expect(isAct(chunk(" \n"), false)).toBe(false);
        expect(isAct({ sessionUpdate: "tool_call", toolCallId: "a" }, true)).toBe(true);
        expect(isAct({ sessionUpdate: "tool_call_update", toolCallId: "a" }, false)).toBe(true);
        expect(isAct({ sessionUpdate: "tool_call_update", toolCallId: "a" }, true)).toBe(false);
        expect(isAct({ entries: [], sessionUpdate: "plan" }, false)).toBe(false);
        expect(isAct({ sessionUpdate: "usage_update" }, false)).toBe(false);
    });
});

describe("how long a turn of the agent's own took", () => {
    it("is from its first act to the last, not through the quiet waited out after it", async () => {
        vi.useFakeTimers({ toFake: ["clearTimeout", "Date", "performance", "setTimeout"] });

        const { firstTurn, lengths, speak, told } = await setup();

        await firstTurn();
        lengths.length = 0;

        await speak("tests finished");
        await tick(500);
        await speak("and they passed");
        await tick(TIMES.afterText);

        expect(told.at(-1)).toBe("end end_turn");
        expect(lengths).toEqual([500]);
    });

    it.each(["cancel", "rest"] as const)("ends at its last word when %s comes while it only waits out its quiet", async (stop) => {
        vi.useFakeTimers({ toFake: ["clearTimeout", "Date", "performance", "setTimeout"] });

        const { firstTurn, lengths, session, speak } = await setup();

        await firstTurn();
        lengths.length = 0;

        await speak("tests finished");
        await tick(500);
        await speak("and they passed");
        await tick(TIMES.afterText - 1);
        void session[stop]();
        await tick(GRACE_MS);

        expect(lengths).toEqual([500]);
    });

    it.each(["works", "asks the person"])("counts up to the first Stop while it %s", async (doing) => {
        vi.useFakeTimers({ toFake: ["clearTimeout", "Date", "performance", "setTimeout"] });

        const { firstTurn, lengths, request, session, update } = await setup();

        await firstTurn();
        lengths.length = 0;

        await (doing === "works" ? update({ sessionUpdate: "tool_call", status: "in_progress", title: "Test", toolCallId: "t1" }) : request(9));
        await tick(4000);
        session.cancel();
        session.cancel();
        await tick(GRACE_MS);

        expect(lengths).toEqual([4000]);
    });
});

describe("an agent that never comes to rest", () => {
    it("ends a turn after a longer quiet once it has begun many in a row, but never sooner while it works", () => {
        const at = (inARow: number, isWorking = false) => quietMs({ afterText: 1, afterWork: 2, whileWorking: 600_000 }, { inARow, isWorking, spokeLast: true });

        expect(at(20)).toBe(1);
        expect(at(21)).toBe(120_000);
        expect(at(21, true)).toBe(600_000);
    });

    it("gathers what it says in fewer turns, and starts afresh after a prompt", async () => {
        const { endPrompt, firstTurn, session, speak, told } = await setup();

        await firstTurn();

        for (let line = 0; line < 30; line += 1) {
            // eslint-disable-next-line no-await-in-loop -- one line after the other
            await speak(`line ${String(line)}`);
            // eslint-disable-next-line no-await-in-loop -- as above
            await tick(TIMES.afterText);
        }

        expect(told.filter((event) => event === "own turn")).toHaveLength(21);
        expect(session.snapshot().turns.at(-1)?.text).toContain("line 20line 21");

        session.send("enough");
        await tick();
        await endPrompt();
        await speak("one more");
        await tick(TIMES.afterText);
        expect(statusOf(session)).toBe("idle");
    });

    it("goes on in another turn after an hour, so the backend never ends one", async () => {
        const { firstTurn, session, speak, told, update } = await setup({ ownTurnTimes: { ...TIMES, whileWorking: MAX_OWN_TURN_MS * 2 } });

        await firstTurn();
        await update({ sessionUpdate: "tool_call", status: "in_progress", title: "Watch", toolCallId: "t1" });
        await tick(MAX_OWN_TURN_MS);
        await speak("still watching");

        expect(told.filter((event) => event === "own turn" || event.startsWith("end"))).toEqual(["own turn", "end end_turn", "own turn"]);
        expect(session.snapshot().turns.at(-1)).toMatchObject({ text: "still watching", tools: [{ id: "t1" }] });

        // The call that ran all along is reported in the turn that goes on, and keeps that one open.
        await tick(TIMES.afterText * 2);
        expect(statusOf(session)).toBe("busy");
        await update({ sessionUpdate: "tool_call_update", status: "completed", toolCallId: "t1" });
        expect(told.at(-1)).toBe("tool t1 completed");
    });

    it("keeps the last of its own turns and every turn of the person's", async () => {
        const { firstTurn, session, speak, update } = await setup();

        await firstTurn();
        await update({ sessionUpdate: "tool_call", status: "in_progress", title: "Serve", toolCallId: "t1" });
        await tick(TIMES.whileWorking);

        for (let line = 0; line < MAX_KEPT_OWN_TURNS + 5; line += 1) {
            // eslint-disable-next-line no-await-in-loop -- one line after the other
            await speak(`line ${String(line)}`);
            // eslint-disable-next-line no-await-in-loop -- as above
            await tick(120_000);
        }

        const { turns } = session.snapshot();

        expect(turns).toHaveLength(MAX_KEPT_OWN_TURNS + 1);
        expect(turns[0]?.user).toBe("go");
        expect(turns[1]?.text).toBe("line 5");

        // A call of a turn that was forgotten reports late: it is not taken for a new one.
        await update({ sessionUpdate: "tool_call_update", status: "completed", toolCallId: "t1" });
        expect(session.snapshot().turns.flatMap(({ tools }) => tools)).toEqual([]);
    });
});

describe("a turn the agent begins itself", () => {
    it("shows what it says between two prompts, and ends once it has been quiet", async () => {
        const { firstTurn, session, speak, told } = await setup();

        await firstTurn();
        await speak("The build is green.");
        expect(statusOf(session)).toBe("busy");

        await tick(TIMES.afterText - 1);
        await speak(" All 12 tests pass.");
        await tick(TIMES.afterText - 1);
        expect(statusOf(session)).toBe("busy");
        await tick(1);

        expect(statusOf(session)).toBe("idle");
        expect(told[0]).toBe("own turn");
        expect(told.slice(1, -1).join("")).toBe("text The build is green.text  All 12 tests pass.");
        expect(told.at(-1)).toBe("end end_turn");
        expect(session.snapshot().turns.at(-1)).toMatchObject({ own: true, stopReason: "end_turn", text: "The build is green. All 12 tests pass.", user: "" });
        // The turn before it keeps only its own words.
        expect(session.snapshot().turns[0]?.text).toBe("working in the background");
    });

    it("waits longer after a tool, whose result the agent's model still has to answer, and longest while a call runs", async () => {
        const { firstTurn, session, told, update } = await setup();

        await firstTurn();
        await update({ kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "Test", toolCallId: "t1" });
        await tick(TIMES.whileWorking - 1);
        expect(statusOf(session)).toBe("busy");
        await update({ sessionUpdate: "tool_call_update", status: "completed", toolCallId: "t1" });
        await tick(TIMES.afterWork - 1);
        expect(statusOf(session)).toBe("busy");
        await tick(1);

        expect(statusOf(session)).toBe("idle");
        expect(told).toEqual(["own turn", "tool t1 in_progress", "tool t1 completed", "end end_turn"]);
    });

    it("ends after a long silence although a call never reported its end", async () => {
        const { firstTurn, session, update } = await setup();

        await firstTurn();
        await update({ sessionUpdate: "tool_call", status: "in_progress", title: "Lost", toolCallId: "t1" });
        await tick(TIMES.whileWorking);

        expect(statusOf(session)).toBe("idle");
    });

    it("is not begun by a greeting before the first prompt, a blank, a plan or a late report of an earlier turn's call", async () => {
        const { endPrompt, session, speak, told, update } = await setup();

        await speak("Welcome!");
        session.send("go");
        await tick();
        await update({ sessionUpdate: "tool_call", status: "in_progress", title: "Serve", toolCallId: "t1" });
        await endPrompt();
        told.length = 0;

        await speak("\n");
        await update({ entries: [], sessionUpdate: "plan" });
        await update({ sessionUpdate: "tool_call_update", status: "completed", toolCallId: "t1" });

        expect(statusOf(session)).toBe("idle");
        expect(told.filter((event) => event === "own turn")).toEqual([]);
    });

    it("is not begun while a move holds the session", async () => {
        let isHeld = false;
        const { answerOf, firstTurn, request, session, speak, told } = await setup({ heldForMove: () => isHeld });

        await firstTurn();
        isHeld = true;
        await speak("still here");
        await request(9);

        expect(statusOf(session)).toBe("idle");
        expect(told).not.toContain("own turn");
        expect(answerOf(9)).toEqual({ outcome: { outcome: "cancelled" } });
    });

    it("says that it runs on the linked server, and does not take over an earlier turn's failure", async () => {
        const link = {
            close: () => {},
            failure: undefined as string | undefined,
            listen: () => {},
            ownTurn: () => {
                link.failure = undefined;
            },
            ready: async () => undefined,
        };
        const { firstTurn, session, speak, told } = await setup({ link });

        await firstTurn();
        link.failure = "The linked server broke off.";
        await speak("done");
        await tick(TIMES.afterText);

        expect(statusOf(session)).toBe("idle");
        expect(told).toEqual(["own turn", "linked false", "text done", "end end_turn"]);
    });
});

describe("what the agent asks between two prompts", () => {
    it("is asked like any other request, and the turn waits for the person however long it takes", async () => {
        const { answerOf, firstTurn, request, session, told, waiting } = await setup();

        await firstTurn();
        await request(9);
        expect(waiting).toHaveLength(1);

        await tick(TIMES.whileWorking * 3);
        expect(statusOf(session)).toBe("busy");
        expect(answerOf(9)).toBeUndefined();

        waiting[0]?.answer({ optionId: "allow", outcome: "selected" });
        await tick();
        expect(answerOf(9)).toEqual({ outcome: { optionId: "allow", outcome: "selected" } });

        await tick(TIMES.afterWork);
        expect(statusOf(session)).toBe("idle");
        expect(told).toEqual(["own turn", "asked", "resolved allowed", "end end_turn"]);
    });

    it("is asked again in the turn of a prompt that comes meanwhile, never answered unseen", async () => {
        const { agent, answerOf, endPrompt, firstTurn, request, session, told, waiting } = await setup();

        await firstTurn();
        await request(9);

        expect(session.send("and the docs?")).toEqual({ status: "started" });
        await tick();

        // The agent has the prompt at once, and its request is still open, in the prompt's turn.
        expect(agent.written.filter((frame) => frame.method === "session/prompt")).toHaveLength(2);
        expect(answerOf(9)).toBeUndefined();
        expect(told).toEqual(["own turn", "asked", "resolved cancelled", "end end_turn", "turn and the docs?", "asked"]);

        waiting[0]?.answer({ optionId: "allow", outcome: "selected" });
        await tick();
        expect(answerOf(9)).toEqual({ outcome: { optionId: "allow", outcome: "selected" } });
        await endPrompt();
        expect(statusOf(session)).toBe("idle");
    });

    it("reports a call that was still open in the turn of the prompt that comes meanwhile", async () => {
        const { firstTurn, session, told, update } = await setup();

        await firstTurn();
        await update({ sessionUpdate: "tool_call", status: "in_progress", title: "Test", toolCallId: "t1" });
        await update({ sessionUpdate: "tool_call", status: "completed", title: "Read", toolCallId: "t2" });
        session.send("and the docs?");
        await tick();
        await update({ sessionUpdate: "tool_call_update", status: "completed", toolCallId: "t1" });

        expect(told.slice(-3)).toEqual(["turn and the docs?", "tool t1 in_progress", "tool t1 completed"]);
        expect(session.snapshot().turns.slice(1).map(({ tools }) => tools.map(({ id }) => id))).toEqual([["t2"], ["t1"]]);
    });

    it("asks a form question the same way, and again in the turn of a prompt that comes meanwhile", async () => {
        const answers: ((outcome: { outcome: "cancelled" } | { answers: { fieldId: string; value: string }[]; outcome: "answered" }) => void)[] = [];
        const asked: string[] = [];
        const questions = {
            ask: async (question: { fields: { id: string }[] }) => {
                asked.push(question.fields[0]?.id ?? "");

                return await new Promise((resolve) => {
                    answers.push(resolve as never);
                });
            },
            cancel: () => true,
            cancelSession: () => {
                const open = [...answers];

                answers.length = 0;

                for (const answer of open) {
                    answer({ outcome: "cancelled" });
                }
            },
        } as unknown as QuestionGate;
        const { answerOf, firstTurn, request, session, told } = await setup({ questions });
        const form = { message: "Which branch?", mode: "form", requestedSchema: { properties: { branch: { title: "Branch", type: "string" } }, required: ["branch"], type: "object" } };

        await firstTurn();
        await request(9, "elicitation/create", form);
        await tick(TIMES.whileWorking);
        expect(statusOf(session)).toBe("busy");

        session.send("hurry");
        await tick();
        expect(asked).toHaveLength(2);
        expect(answerOf(9)).toBeUndefined();
        expect(told).toEqual(["own turn", "question", "question cancelled", "end end_turn", "turn hurry", "question"]);
    });

    it("is dropped when the agent withdraws it, and the turn then ends", async () => {
        const { agent, answerOf, cancelled, firstTurn, request, session, told, waiting } = await setup();

        await firstTurn();
        await request(9);
        agent.say({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 9 } });
        await tick();

        expect(cancelled.count).toBe(1);
        expect(waiting).toEqual([]);
        expect(answerOf(9)).toEqual({ outcome: { outcome: "cancelled" } });
        await tick(TIMES.afterWork);
        expect(statusOf(session)).toBe("idle");
        expect(told).toEqual(["own turn", "asked", "resolved cancelled", "end end_turn"]);
    });
});

describe("a Stop of a prompt that the agent does not answer", () => {
    it("ends the session after the grace period and names the cause, which lets the chat go on in a new one", async () => {
        const { session, told } = await setup();

        session.send("go");
        await tick();
        session.cancel();
        await tick(GRACE_MS - 1);
        expect(statusOf(session)).toBe("busy");

        await tick(1);
        expect(statusOf(session)).toBe("ended");
        expect(told.at(-1)).toBe("session ended stop_unanswered");
    });
});

describe("the end of a session", () => {
    it.each([
        ["an agent that exits by itself", "agent_ended", ({ agent }: Setup) => agent.end()],
        ["an agent that is killed from outside", "agent_ended", ({ agent }: Setup) => agent.process.killNow()],
        ["a close on purpose", "closed", ({ session }: Setup) => session.close()],
    ])("says how it ended for %s", async (_case, how, end) => {
        const world = await setup();

        await end(world);
        await tick();

        expect(statusOf(world.session)).toBe("ended");
        expect(world.told).toEqual([`session ended ${how}`]);
    });
});

describe("a Stop of the agent's own turn", () => {
    it("tells the agent, ends the turn and what it asked, and keeps the session", async () => {
        const { agent, answerOf, firstTurn, request, session, told } = await setup();

        await firstTurn();
        await request(9);
        session.cancel();
        await tick(GRACE_MS * 2);

        expect(agent.written.some((frame) => frame.method === "session/cancel")).toBe(true);
        expect(answerOf(9)).toEqual({ outcome: { outcome: "cancelled" } });
        expect(statusOf(session)).toBe("idle");
        expect(told).toEqual(["own turn", "asked", "resolved cancelled", "end cancelled"]);
    });

    it("takes what the agent flushes right after for the stopped turn, and shows it again when it goes on later", async () => {
        const { answerOf, firstTurn, request, session, speak, told } = await setup();

        await firstTurn();
        await speak("one");
        session.cancel();
        await tick();
        told.length = 0;

        await speak("two");
        await request(9);
        expect(answerOf(9)).toEqual({ outcome: { outcome: "cancelled" } });
        expect(statusOf(session)).toBe("idle");
        expect(told).not.toContain("own turn");

        await tick(GRACE_MS);
        await speak("three");
        expect(statusOf(session)).toBe("busy");
        expect(told).toContain("own turn");
    });

    it("begins no turn from the flush of a stopped prompt either", async () => {
        const { endPrompt, session, speak, told } = await setup();

        session.send("go");
        await tick();
        session.cancel();
        await endPrompt();
        await speak("late");

        expect(statusOf(session)).toBe("idle");
        expect(told).not.toContain("own turn");
    });
});

describe("while one turn is ending and the next has not begun", () => {
    /** The end of a turn is held back by the record of its folder, as with file checkpoints. */
    const withHeldEnd = async () => {
        const held = { end: (): void => {} };
        const recorded = new Promise<undefined>((resolve) => {
            held.end = () => {
                resolve(undefined);
            };
        });
        const event = { checkpointId: "cp", kind: "checkpoint", state: "before", status: "ready" };
        const checkpoints = {
            afterTurn: async () => await recorded,
            beforeTurn: async () => event,
        } as unknown as SessionOptions["checkpoints"];
        const world = await setup({ checkpoints });

        world.session.send("go");
        await tick();
        await tick();

        const release = async () => {
            held.end();
            await tick();
        };

        return { ...world, release };
    };

    it("keeps what the agent says and asks for a turn of its own", async () => {
        const { endPrompt, release, request, session, speak, told, waiting } = await withHeldEnd();

        await endPrompt();
        expect(statusOf(session)).toBe("busy");
        told.length = 0;
        await speak("One more thing.");
        await request(9);
        expect(told).toEqual([]);
        await release();

        expect(told).toEqual(["end end_turn", "own turn", "text One more thing.", "asked"]);
        expect(waiting).toHaveLength(1);
    });

    it("keeps the pieces of a text in order, line breaks too, and counts the quiet by what was held", async () => {
        const { endPrompt, release, session, speak, update } = await withHeldEnd();

        await endPrompt();
        await speak("Done.");
        await speak("\n\n");
        await speak("Next");
        await update({ sessionUpdate: "tool_call", status: "in_progress", title: "Build", toolCallId: "t9" });
        await release();

        expect(session.snapshot().turns.at(-1)).toMatchObject({ own: true, text: "Done.\n\nNext" });
        await tick(TIMES.whileWorking - 1);
        expect(statusOf(session)).toBe("busy");
        await tick(1);
        expect(statusOf(session)).toBe("idle");
    });

    it("begins no turn from it after a Stop", async () => {
        const { agent, answerOf, endPrompt, release, request, session, speak, told } = await withHeldEnd();

        await endPrompt();
        await speak("One more thing.");
        await request(9);
        session.cancel();
        await release();

        // The agent is told: it was at work although no turn ran.
        expect(agent.written.some((frame) => frame.method === "session/cancel")).toBe(true);

        expect(statusOf(session)).toBe("idle");
        expect(told).not.toContain("own turn");
        expect(answerOf(9)).toEqual({ outcome: { outcome: "cancelled" } });
    });

    it("hands it to the prompt that was waiting", async () => {
        const { endPrompt, release, request, session, speak, told } = await withHeldEnd();

        session.send("next");
        await endPrompt();
        told.length = 0;
        await speak("One more thing.");
        await request(9);
        await release();

        expect(told).toContain("turn next");
        expect(told).toContain("asked");
        expect(told).not.toContain("own turn");
        expect(session.snapshot().turns.at(-1)?.text).toBe("One more thing.");
    });
});

describe("the end of the session", () => {
    it("ends a turn that was only waiting out the quiet as whole, and one still at work as failed", async () => {
        const quiet = await setup();

        await quiet.firstTurn();
        await quiet.speak("done");
        await quiet.session.close();
        expect(quiet.told.slice(-2)).toEqual(["end end_turn", "session ended closed"]);

        const working = await setup();

        await working.firstTurn();
        await working.update({ sessionUpdate: "tool_call", status: "in_progress", title: "Test", toolCallId: "t1" });
        await working.session.close();
        expect(working.told.slice(-2)).toEqual(["end failed", "session ended closed"]);
    });
});

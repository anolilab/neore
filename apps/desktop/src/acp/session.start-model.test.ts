/** The model a chat was started for: the session is on it before it takes a prompt, by the agent's own word, or it does not open and says why. */
import { createInterface } from "node:readline";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_CHOICES } from "./agent-options";
import type { SessionStatePatch } from "./host-events";
import { AgentSession } from "./session";
import type { StartModel } from "./start-model";
import { stubProcess } from "./testing/stub-process";

const CHOICES = [{ name: "Fast", value: "fast" }, { name: "Deep", value: "deep" }];
const MODEL = { category: "Model", currentValue: "fast", id: "model", name: "Model", options: CHOICES, type: "select" };
const ON_DEEP = { ...MODEL, currentValue: "deep" };
const DEEP: StartModel = { optionId: "model", valueId: "deep" };

/** What the agent sends for a request, in one write: frames without an `id` are the answer. `exit` ends its output there, and the process a moment later. */
type Reply = "exit" | "nothing" | Record<string, unknown>[];

const update = (configOptions: unknown, sessionId = "fresh") => {
    return { method: "session/update", params: { sessionId, update: { configOptions, sessionUpdate: "config_option_update" } } };
};

const starting = (
    startModel: StartModel | undefined,
    { load, open = { configOptions: [MODEL] }, opening, resumeSessionId, set = [{ result: { configOptions: [ON_DEEP] } }] }: {
        load?: Reply;
        /** What the answer to `session/new` holds beside the id. */
        open?: Record<string, unknown>;
        opening?: Reply;
        resumeSessionId?: string;
        set?: Reply;
    } = {},
) => {
    const { child, exit } = stubProcess();
    const methods: string[] = [];
    const sessionOpened = vi.fn();
    const states: SessionStatePatch[] = [];
    const replies: Record<string, Reply> = {
        initialize: [{ result: { agentCapabilities: { loadSession: true }, protocolVersion: 1 } }],
        "session/load": load ?? [{ result: open }],
        "session/new": opening ?? [{ result: { sessionId: "fresh", ...open } }],
        "session/prompt": [{ result: { stopReason: "end_turn" } }],
        "session/set_config_option": set,
    };

    createInterface({ input: child.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line) as { id: number; method: string };
        const reply = replies[method] ?? "nothing";

        methods.push(method);

        if (reply === "exit") {
            child.stdout.end();
            setTimeout(exit, 100, 7);
        } else if (reply !== "nothing") {
            child.stdout.write(reply.map((frame) => `${JSON.stringify({ jsonrpc: "2.0", ...!("method" in frame) && { id }, ...frame })}\n`).join(""));
        }
    });

    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        folder: "/work",
        gate: { ask: async () => { return { outcome: "cancelled" }; }, cancelRequest: () => false, cancelSession: () => {} },
        hostInfo: { agentKey: "example", agentLabel: "Example", folderId: "f1", folderLabel: "work" },
        observer: {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened,
            sessionState: (_id, state) => {
                states.push(state);
            },
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded: () => {},
            turnStarted: () => {},
        },
        onChange: () => {},
        process: child,
        ...startModel !== undefined && { startModel },
        ...resumeSessionId !== undefined && { resumeSessionId },
    });

    return { methods, say: (frame: object) => child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`), session, sessionOpened, states };
};

/** The pipes between the session and its agent are real, the clock is not. */
const settle = async (ms = 0): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);

    for (let turn = 0; turn < 5; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- one turn of the event loop after the other
        await new Promise((resolve) => {
            setImmediate(resolve);
        });
    }
};

/** How the start ended, and after how long at most: "opened", or its error's words. */
const outcomeOf = async (session: AgentSession, limitMs = 15_000): Promise<{ ms: number; said: string }> => {
    let said: string | undefined;

    const start = async (): Promise<void> => {
        try {
            await session.start();
            said = "opened";
        } catch (error) {
            said = (error as Error).message;
        }
    };

    void start();

    let ms = 0;

    for (await settle(); said === undefined && ms < limitMs; ms += 250) {
        // eslint-disable-next-line no-await-in-loop -- the clock moves until the start has ended
        await settle(250);
    }

    return { ms, said: said ?? "still starting" };
};

const reportedModel = (states: SessionStatePatch[]): string | undefined => states.at(-1)?.configOptions?.find((option) => option.id === "model")?.currentValue;

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });
});

afterEach(() => {
    vi.useRealTimers();
});

describe("a session started for a model", () => {
    it.each([["a new session", undefined, "session/new"], ["a saved session it loads", "saved", "session/load"]])(
        "takes it in %s before a prompt can leave, and is told of only on it",
        async (_name, resumeSessionId, opening) => {
            const { methods, session, states } = starting(DEEP, { ...resumeSessionId !== undefined && { resumeSessionId } });
            const start = outcomeOf(session);

            // Typed at the computer while the session starts.
            expect(() => session.send("early")).toThrow("still starting");
            expect(await start).toMatchObject({ said: "opened" });
            session.send("fix it");
            await settle();

            expect(methods).toEqual(["initialize", opening, "session/set_config_option", "session/prompt"]);
            expect(states).toHaveLength(1);
            expect(reportedModel(states)).toBe("deep");
        },
    );

    it("asks for nothing when the agent is on it already, nor when no model was chosen", async () => {
        const on = starting({ optionId: "model", valueId: "fast" });
        const without = starting(undefined);

        expect(await outcomeOf(on.session)).toEqual({ ms: 0, said: "opened" });
        expect(await outcomeOf(without.session)).toEqual({ ms: 0, said: "opened" });
        expect(on.methods).toEqual(["initialize", "session/new"]);
        expect(without.methods).toEqual(["initialize", "session/new"]);
    });

    const gone = "The agent does not offer the model this chat was started for. Nothing was sent to it.";
    const refused = "The agent did not take the model this chat was started for. Nothing was sent to it.";
    const unanswered = "The agent did not answer when it was asked for the model this chat was started for. Nothing was sent to it.";
    const unconfirmed = "The agent did not confirm that it is on the model this chat was started for. Nothing was sent to it.";
    const unlisted = "The agent did not list its models, so it could not be put on the one this chat was started for. Nothing was sent to it.";

    it.each<[string, string, StartModel, Parameters<typeof starting>[1]]>([
        ["does not list it any more", gone, { optionId: "model", valueId: "old" }, {}],
        ["says that it has no options", gone, DEEP, { open: { configOptions: [] } }],
        ["files that option under modes", gone, DEEP, { open: { configOptions: [{ ...MODEL, category: "mode" }] } }],
        ["files that option under nothing", gone, DEEP, { open: { configOptions: [{ ...MODEL, category: undefined }] } }],
        [
            "lists that option as a mode too",
            gone,
            DEEP,
            { open: { configOptions: [MODEL], modes: { availableModes: [{ id: "model", name: "Everything" }], currentModeId: "model" } } },
        ],
        ["never lists its options", unlisted, DEEP, { open: {} }],
        ["loads the saved session and never lists its options", unlisted, DEEP, { load: [{ result: {} }], resumeSessionId: "saved" }],
        ["refuses it", refused, DEEP, { set: [{ error: { code: -32_000, message: "not in your plan: private words" } }] }],
        ["answers that it is on another one", refused, DEEP, { set: [{ result: { configOptions: [MODEL] } }] }],
        ["does not answer", unanswered, DEEP, { set: "nothing" }],
        ["answers without saying which one it is on", unconfirmed, DEEP, { set: [{ result: {} }] }],
        ["says that it is on another one after such an answer", refused, DEEP, { set: [{ result: {} }, update([{ ...MODEL, currentValue: "third" }])] }],
    ])("ends within its time, and says why in the app's own words, when the agent %s", async (_name, words, model, agent) => {
        const { methods, session, sessionOpened, states } = starting(model, agent);

        const { ms, said } = await outcomeOf(session);

        expect(said).toBe(words);
        expect(ms).toBeLessThan(12_000);
        expect(methods).not.toContain("session/prompt");
        expect(session.summary().status).toBe("ended");
        expect(sessionOpened).not.toHaveBeenCalled();
        expect(states).toEqual([]);
    });

    it.each([["a new session", undefined], ["a saved session it loads", "saved"]])(
        "waits for a list the agent sends after the answer that opens %s, in the same breath or later",
        async (_name, resumeSessionId) => {
            const id = resumeSessionId ?? "fresh";
            const agent = { open: {}, ...resumeSessionId !== undefined && { resumeSessionId } };
            const later = starting(DEEP, agent);
            const start = outcomeOf(later.session);

            await settle(1000);
            expect(later.sessionOpened).not.toHaveBeenCalled();
            later.say(update([MODEL], id));
            expect(await start).toMatchObject({ said: "opened" });
            expect(reportedModel(later.states)).toBe("deep");

            const reply = [{ result: { sessionId: "fresh" } }, update([MODEL], id)];
            const together = starting(DEEP, { ...agent, load: reply, opening: reply });

            expect(await outcomeOf(together.session)).toEqual({ ms: 0, said: "opened" });
            expect(reportedModel(together.states)).toBe("deep");
        },
    );

    it("takes the agent's own update for its word when its answer holds no list, and reports that model", async () => {
        const { session, states } = starting(DEEP, { set: [{ result: {} }, update([ON_DEEP])] });

        expect(await outcomeOf(session)).toMatchObject({ said: "opened" });
        expect(reportedModel(states)).toBe("deep");
    });

    it("is not put off by an update that repeats the model of before while the agent is asked", async () => {
        const { session, states } = starting(DEEP, { set: [update([MODEL]), { result: { configOptions: [ON_DEEP] } }] });

        expect(await outcomeOf(session)).toMatchObject({ said: "opened" });
        expect(reportedModel(states)).toBe("deep");
    });

    it("finds a model past the choices that are reported", async () => {
        const many = Array.from({ length: MAX_CHOICES + 20 }, (_, index) => `m${String(index)}`);
        const options = [
            ...many.map((value) => {
                return { name: value, value };
            }),
            ...CHOICES,
        ];
        const { methods, session, states } = starting(DEEP, {
            open: { configOptions: [{ ...MODEL, currentValue: "m0", options }] },
            set: [{ result: { configOptions: [{ ...ON_DEEP, options }] } }],
        });

        expect(await outcomeOf(session)).toMatchObject({ said: "opened" });
        expect(methods).toContain("session/set_config_option");
        expect(reportedModel(states)).toBe("deep");
    });

    it("says how the agent ended when it ends while it is asked, not that it refused the model", async () => {
        const { session } = starting(DEEP, { set: "exit" });

        expect(await outcomeOf(session)).toMatchObject({ said: "the agent exited with code 7" });
    });

    it("keeps what the agent sends meanwhile until the session is open", async () => {
        const commands = { method: "session/update", params: { sessionId: "fresh", update: { availableCommands: [{ description: "d", name: "review" }], sessionUpdate: "available_commands_update" } } };
        const { session, sessionOpened, states } = starting(DEEP, { opening: [{ result: { configOptions: [MODEL], sessionId: "fresh" } }, commands] });

        sessionOpened.mockImplementation(() => {
            expect(states.filter((state) => state.configOptions !== undefined)).toEqual([]);
        });
        expect(await outcomeOf(session)).toMatchObject({ said: "opened" });
        expect(states.find((state) => state.availableCommands !== undefined)?.availableCommands?.[0]?.name).toBe("review");
    });
});

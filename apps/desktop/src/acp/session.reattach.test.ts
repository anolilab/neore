/**
 * A session the backend starts with a saved session id (harness switch S4): the agent is asked to load it when it
 * said it can, and the backend is told whether that worked. A load that fails opens a fresh session and says why, so
 * the thread hands the conversation over instead of starting from nothing. Against the scripted agent, which refuses
 * `session/load` unless it advertised it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { SessionStatePatch } from "./host-events";
import type { HostSessionInfo, SessionObserver } from "./ingest";
import { AcpManager } from "./manager";
import type { PermissionGate, PermissionRequest } from "./permission";
import { spawnAgent } from "./process";
import { ModelUnavailableError } from "./saved-model";
import { Scratch } from "./testing/harness";

let scratch: Scratch;
let manager: AcpManager;
let opened: HostSessionInfo[];
let states: SessionStatePatch[];
let asked: PermissionRequest[];

const gate: PermissionGate = {
    ask: async (request) => {
        asked.push(request);

        return { outcome: "cancelled" };
    },
    cancelRequest: () => false,
    cancelSession: () => {},
};

const observer: SessionObserver = {
    permissionRequested: () => {},
    permissionResolved: () => {},
    sessionEnded: () => {},
    sessionOpened: (_id, info) => {
        opened.push(info);
    },
    sessionState: (_id, patch) => {
        states.push(patch);
    },
    text: () => {},
    thought: () => {},
    tool: () => {},
    turnEnded: () => {},
    turnStarted: () => {},
};

const startWith = async (env: Record<string, string>, nativeSessionId?: string, forkSessionId?: string): Promise<string> => {
    manager = new AcpManager({
        appVersion: "9.9.9",
        gate,
        hostInfo: () => {
            return { folderId: "f1", folderLabel: "neore" };
        },
        observer,
        onChange: () => {},
        plan: (_key, folder) => scratch.plan(env, folder),
        spawn: spawnAgent,
        startupTimeoutMs: 8000,
    });

    return await manager.startSession("fake", "Fake Agent", scratch.work, {
        folderId: "f1",
        sessionId: "web-1",
        threadId: "t1",
        ...(nativeSessionId !== undefined && { nativeSessionId }),
        ...(forkSessionId !== undefined && { forkSessionId }),
    });
};

const methods = () => scratch.methods();

beforeEach(() => {
    scratch = new Scratch();
    opened = [];
    states = [];
    asked = [];
});

afterEach(() => {
    manager.killAll();
    expect(scratch.violations()).toEqual([]);
    scratch.dispose();
});

describe("a start with a saved session id", () => {
    it("loads it when the agent advertised loading, reports it, and opens no new session", async () => {
        await startWith({ FAKE_AGENT_SESSIONS: "list,load" }, "s-new");

        expect(methods()).toContain("session/load");
        expect(methods()).not.toContain("session/new");
        expect(opened[0]).toMatchObject({ nativeSessionId: "s-new", reattach: { loaded: true } });
    });

    it("does not offer an option the agent replayed while it loaded, when its load answer names none", async () => {
        await startWith({ FAKE_AGENT_LOAD_REPLAYS_OPTIONS: "1", FAKE_AGENT_SESSIONS: "load" }, "s-new");

        expect(opened[0]?.reattach?.loaded).toBe(true);
        // The model the history replayed is not what the session offers now: the answer names no option, so none is reported.
        expect(states.some((patch) => (patch as { configOptions?: unknown }).configOptions !== undefined)).toBe(false);
    });

    it("sends no load frame to an agent that did not advertise it, and opens a new session saying why", async () => {
        await startWith({ FAKE_AGENT_SESSIONS: "list" }, "s-new");

        expect(methods()).not.toContain("session/load");
        expect(methods()).toContain("session/new");
        expect(opened[0]?.reattach?.loaded).toBe(false);
        expect(opened[0]?.reattach?.reason).toBe("load_unsupported");
        expect(opened[0]?.nativeSessionId).toBe("fake-session-1");
    });

    it("opens a new session and gives the agent's reason when the load fails", async () => {
        await startWith({ FAKE_AGENT_SESSIONS: "load" }, "s-gone");

        expect(methods()).toContain("session/load");
        expect(methods()).toContain("session/new");
        expect(opened[0]).toMatchObject({ nativeSessionId: "fake-session-1", reattach: { loaded: false } });
        expect(opened[0]?.reattach?.reason).toBe("load_failed");
    });

    it.each([
        ["did not load, which is handed the conversation instead", "s-gone", true],
        ["loaded", "s-new", false],
    ])("says to the core of each request whether its session %s", async (_case, saved, isHandedOver) => {
        const id = await startWith({ FAKE_AGENT_SESSIONS: "list,load" }, saved);

        manager.send(id, "perm");
        await expect.poll(() => asked.length, { timeout: 8000 }).toBe(1);

        expect(asked[0]?.isHandedOver).toBe(isHandedOver);
    });

    it("reports nothing about a reattach on an ordinary start", async () => {
        await startWith({ FAKE_AGENT_SESSIONS: "load" });

        expect(methods()).not.toContain("session/load");
        expect(opened[0]?.reattach).toBeUndefined();
    });
});

describe("a saved session whose model the agent moved or could not keep on its provider", () => {
    const modelValues = (): string[] =>
        states.flatMap((patch) => (patch.configOptions ?? []).filter((option) => option.category === "model").map((option) => option.currentValue));

    it("shows the model it runs now, and tells the person once, as the first words of the first reply", async () => {
        const id = await startWith({ FAKE_AGENT_LOAD_MODEL_CHANGED: "anthropic:m9,anthropic:m1", FAKE_AGENT_SESSIONS: "load" }, "s-new");

        expect(opened[0]).toMatchObject({ reattach: { loaded: true } });
        // The backend's stored model is the new one: the picker and the next prompts show it.
        expect(modelValues()).toEqual(["anthropic:m1"]);

        manager.send(id, "hello");
        await expect.poll(() => manager.snapshot(id).turns[0]?.stopReason, { timeout: 8000 }).toBe("end_turn");
        manager.send(id, "hello");
        await expect.poll(() => manager.snapshot(id).turns[1]?.stopReason, { timeout: 8000 }).toBe("end_turn");

        const [first, second] = manager.snapshot(id).turns;

        expect(first?.text).toBe("anthropic:m9 is no longer offered; this session now uses anthropic:m1.\n\nHello world");
        expect(second?.text).toBe("Hello world");
    });

    it("says nothing when the load kept the session's model", async () => {
        const id = await startWith({ FAKE_AGENT_SESSIONS: "load" }, "s-new");

        manager.send(id, "hello");
        await expect.poll(() => manager.snapshot(id).turns[0]?.stopReason, { timeout: 8000 }).toBe("end_turn");
        expect(manager.snapshot(id).turns[0]?.text).toBe("Hello world");
    });

    /** The message a start that the agent refuses on its model fails with; the fake agent also prints a line to its standard error and puts a planted secret in its own words. */
    const refusedWith = async (refusal: string): Promise<string> => {
        try {
            await startWith({ FAKE_AGENT_LOAD_REFUSES_MODEL: refusal, FAKE_AGENT_SESSIONS: "load" }, "s-new");
        } catch (error) {
            return (error as Error).message;
        }

        return "the start did not fail";
    };

    it("opens no new session when the agent refuses the load for want of a model of its provider, and words the failure itself", async () => {
        // The whole message, and nothing after it: not the agent's words, not its standard error.
        expect(await refusedWith("1")).toBe(
            "This saved session used anthropic, and no anthropic model is offered now, so it was not resumed on another provider. Set anthropic up again, then open it.",
        );

        // Neither a new session (whose first model may be another provider's) nor a hand-over of the conversation to one.
        expect(methods()).toContain("session/load");
        expect(methods()).not.toContain("session/new");
        expect(opened).toEqual([]);
    });

    it("leaves a provider name that is not the shape of one out of the message", async () => {
        expect(await refusedWith("bad")).toBe("This saved session's model is not offered any more and names no provider to resume on, so it was not resumed on another provider.");
        expect(methods()).not.toContain("session/new");
    });

    it("keeps the refusal's type, so a caller can tell it from a failed load", async () => {
        await expect(startWith({ FAKE_AGENT_LOAD_REFUSES_MODEL: "none", FAKE_AGENT_SESSIONS: "load" }, "s-new")).rejects.toBeInstanceOf(ModelUnavailableError);
    });
});

describe("a start that forks a session", () => {
    it("forks it when the agent advertised forking, and opens the fork under its new id", async () => {
        await startWith({ FAKE_AGENT_SESSIONS: "load,fork" }, undefined, "s-new");

        expect(methods()).toContain("session/fork");
        expect(methods()).not.toContain("session/new");
        expect(methods()).not.toContain("session/load");
        expect(opened[0]).toMatchObject({ fork: { forked: true }, nativeSessionId: "s-new-fork" });
        expect(opened[0]?.reattach).toBeUndefined();
    });

    it("sends no fork frame to an agent that did not advertise it, and opens a new session saying why", async () => {
        await startWith({ FAKE_AGENT_SESSIONS: "load" }, undefined, "s-new");

        expect(methods()).not.toContain("session/fork");
        expect(methods()).toContain("session/new");
        expect(opened[0]).toMatchObject({ fork: { forked: false, reason: "fork_unsupported" }, nativeSessionId: "fake-session-1" });
    });

    it("opens a new session and says the fork failed when the agent refuses it", async () => {
        await startWith({ FAKE_AGENT_SESSIONS: "fork" }, undefined, "s-gone");

        expect(methods()).toContain("session/fork");
        expect(methods()).toContain("session/new");
        expect(opened[0]).toMatchObject({ fork: { forked: false, reason: "fork_failed" }, nativeSessionId: "fake-session-1" });
    });

    it("opens a new session when the agent answers with the source's own id, so nothing is sent into the source", async () => {
        await startWith({ FAKE_AGENT_FORK_SAME: "1", FAKE_AGENT_SESSIONS: "fork" }, undefined, "s-new");

        expect(methods()).toContain("session/fork");
        expect(methods()).toContain("session/new");
        expect(opened[0]).toMatchObject({ fork: { forked: false, reason: "fork_failed" }, nativeSessionId: "fake-session-1" });
    });
});

describe("a fork whose source session is on this computer", () => {
    /** Opens the source (the agent's saved session `s-new`, loaded) and then a fork of it, once `before` has run on the source. */
    const forkOfSource = async (before: (sourceId: string) => Promise<void>, watching: SessionObserver = observer): Promise<HostSessionInfo | undefined> => {
        manager = new AcpManager({
            appVersion: "9.9.9",
            hostInfo: () => {
                return { folderId: "f1", folderLabel: "neore" };
            },
            observer: watching,
            onChange: () => {},
            plan: (_key, folder) => scratch.plan({ FAKE_AGENT_SESSIONS: "load,fork", FAKE_AGENT_SLOW_MS: "4000" }, folder),
            spawn: spawnAgent,
            startupTimeoutMs: 8000,
        });

        const sourceId = await manager.startSession("fake", "Fake Agent", scratch.work, { folderId: "f1", nativeSessionId: "s-new", sessionId: "web-src", threadId: "t-src" });

        await expect.poll(() => manager.snapshot(sourceId).status, { timeout: 8000 }).toBe("idle");
        await before(sourceId);
        await manager.startSession("fake", "Fake Agent", scratch.work, { folderId: "f1", forkSessionId: "s-new", sessionId: "web-fork", threadId: "t-fork" });

        return opened.find((info) => info.fork !== undefined);
    };

    it("forks it when the source is idle", async () => {
        const info = await forkOfSource(async () => {});

        expect(methods()).toContain("session/fork");
        expect(info).toMatchObject({ fork: { forked: true }, nativeSessionId: "s-new-fork" });
    });

    it("asks the agent for no fork while the source is in the middle of a turn, and opens fresh saying the fork failed", async () => {
        const info = await forkOfSource(async (sourceId) => {
            manager.send(sourceId, "slow");
            await expect.poll(() => manager.snapshot(sourceId).status, { timeout: 4000 }).toBe("busy");
        });

        expect(methods()).not.toContain("session/fork");
        expect(info).toMatchObject({ fork: { forked: false, reason: "fork_failed" }, nativeSessionId: "fake-session-1" });
    });

    it("asks the agent for no fork while a prompt typed here waits for the fork-hold answer, and the prompt still goes", async () => {
        let answerHold: (() => void) | undefined;
        const holding: SessionObserver = {
            ...observer,
            forkHold: async () => {
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                await new Promise<void>((resolve) => {
                    answerHold = resolve;
                });

                return "clear";
            },
        };
        let sending: Promise<unknown> | undefined;

        // The prompt is waiting on the backend, and the source looks idle: the fork must not take it as free.
        const info = await forkOfSource(async (sourceId) => {
            sending = manager.sendLocal(sourceId, "typed");
        }, holding);

        expect(methods()).not.toContain("session/fork");
        expect(info).toMatchObject({ fork: { forked: false, reason: "fork_failed" }, nativeSessionId: "fake-session-1" });

        answerHold?.();
        await expect(sending).resolves.toMatchObject({ status: "started" });
    });

    it("forks it after the fork hold refused the prompt that was waiting: the reservation is released", async () => {
        const refusing: SessionObserver = { ...observer, forkHold: async () => "held" as const };

        const info = await forkOfSource(async (sourceId) => {
            await expect(manager.sendLocal(sourceId, "typed")).rejects.toThrow("being forked");
        }, refusing);

        expect(methods()).toContain("session/fork");
        expect(info).toMatchObject({ fork: { forked: true }, nativeSessionId: "s-new-fork" });
    });
});

describe("a resumed session with a long history", () => {
    it("still shows the agent's commands, though they arrive after more replayed updates than the early buffer holds", async () => {
        await startWith({ FAKE_AGENT_REPLAY_BURST: "1", FAKE_AGENT_SESSIONS: "load" }, "s-new");

        const commands = states.flatMap((patch) => patch.availableCommands?.map((command) => command.name) ?? []);

        expect(commands).toContain("review");
    });

    it("still shows the agent's commands when the replayed history alone fills the early buffer's bytes", async () => {
        await startWith({ FAKE_AGENT_REPLAY_BYTES: "1", FAKE_AGENT_SESSIONS: "load" }, "s-new");

        const commands = states.flatMap((patch) => patch.availableCommands?.map((command) => command.name) ?? []);

        expect(commands).toContain("review");
    });

    it("says of a start by a key that it began the chat only when it asks for no saved session", async () => {
        const noted: unknown[][] = [];

        for (const saved of [{}, { nativeSessionId: "s-new" }, { forkSessionId: "s-new" }]) {
            manager = new AcpManager({
                appVersion: "9.9.9",
                gate,
                onChange: () => {},
                originSessionOpened: (...args) => {
                    noted.push(args);

                    return false;
                },
                plan: (_key, folder) => scratch.plan({ FAKE_AGENT_SESSIONS: "list,load,fork" }, folder),
                spawn: spawnAgent,
            });
            // eslint-disable-next-line no-await-in-loop -- one agent after the other
            await manager.startSession("fake", "Fake Agent", scratch.work, { folderId: "f1", ...saved, sessionId: "web-1", startedByOrigin: true, threadId: "t-1" });
            // eslint-disable-next-line no-await-in-loop -- see above
            await manager.closeAll();
        }

        expect(noted).toMatchObject([
            [expect.any(String), { byOrigin: true, isFork: false }],
            ["s-new", { byOrigin: false, from: "s-new", isFork: false }],
            [expect.any(String), { byOrigin: false, from: "s-new", isFork: true }],
        ]);
    });
});

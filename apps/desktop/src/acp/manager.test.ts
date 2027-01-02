/**
 * The manager against a real scripted agent process (`testing/fake-agent.mjs`), which checks every frame the
 * host writes against the SDK's schema and the protocol's ordering and logs any violation. Each test ends by
 * asserting there were none.
 */
import { existsSync, mkdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SleepLock } from "../keep-awake";
import { UNSUPPORTED_ON_WINDOWS } from "./agent-platform";
import type { ManagerOptions } from "./manager";
import { AcpManager } from "./manager";
import type { OriginPrompt } from "./origin-prompts";
import { firstExisting, portsSupported } from "./ports/system";
import { spawnAgent } from "./process";
import { openNewSession } from "./protocol";
import { QuietRuns } from "./quiet-runs";
import { NO_SAVED_RECORD } from "./saved-record";
import { AgentSignedOutError } from "./signed-out";
import { alive, CANCEL_ANSWERED_MS, expectGone, Scratch } from "./testing/harness";
import type { AcpUpdate, SessionSnapshot, SpawnPlan } from "./types";
import { ProjectNotAcceptedError } from "./untrusted-project";
import type { ProjectAlone } from "./without-project";

const SENTINEL = "sentinel-secret-7f3a";
const PID_PREFIX = /^pid:\d+/u;
const PID = /pid:(\d+)/u;
const AGENT_PID = /agent:(\d+)/u;
const PID_AND_AGENT = /pid:(\d+) agent:(\d+)/u;
const MISSING_COMMAND = /ENOENT|closed its output|exited/u;

let scratch: Scratch;
let manager: AcpManager;
const plans: { env: Record<string, string>; folder: string | null; key: string }[] = [];

const make = (
    env: Record<string, string> = {},
    options: { cancelGraceMs?: number; endQuietRun?: ManagerOptions["endQuietRun"]; freePlaces?: () => Promise<void>; onAgentSession?: (id: string) => void; onChange?: () => void; onSavedSession?: (id: string) => void; plan?: (key: string, folder: string | null) => Promise<SpawnPlan> | SpawnPlan } = {},
): AcpManager =>
    new AcpManager({
        appVersion: "9.9.9",
        cancelGraceMs: options.cancelGraceMs ?? CANCEL_ANSWERED_MS,
        ...options.endQuietRun !== undefined && { endQuietRun: options.endQuietRun },
        ...options.freePlaces !== undefined && { freePlaces: options.freePlaces },
        ...options.onAgentSession !== undefined && { onAgentSession: options.onAgentSession },
        onChange: options.onChange ?? (() => {}),
        ...options.onSavedSession !== undefined && { onSavedSession: options.onSavedSession },
        plan:
            options.plan ??
            ((key, folder) => {
                const plan = scratch.plan(env, folder);

                plans.push({ env: plan.env, folder, key });

                return plan;
            }),
        spawn: spawnAgent,
        startupTimeoutMs: 8000,
    });

const start = (target: AcpManager = manager): Promise<string> => target.startSession("fake", "Fake", scratch.work);

/** The message of a rejection, or "" when it did not reject. */
const messageOf = async (promise: Promise<unknown>): Promise<string> => {
    try {
        await promise;

        return "";
    } catch (error) {
        return (error as Error).message;
    }
};

const snapshot = (id: string, target: AcpManager = manager): SessionSnapshot => target.snapshot(id);

const idle = (id: string, target: AcpManager = manager) => expect.poll(() => snapshot(id, target).status, { timeout: 8000 }).toBe("idle");

beforeEach(() => {
    scratch = new Scratch();
    plans.length = 0;
    manager = make();
});

afterEach(() => {
    manager.killAll();
    scratch.dispose();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

describe("a command of the agent", () => {
    /** Answers as Codex's own server does, without the `jsonrpc` member, and says what it was started with. */
    const SERVER = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        console.log(JSON.stringify(method === "fail" ? { error: { code: 1, message: "no: " + process.env.API_KEY }, id } : { id, result: { args: process.argv.slice(1), pid: process.pid } }));
    });`;

    beforeEach(() => {
        manager = make(
            {},
            {
                plan: (_key, folder) => {
                    return { ...scratch.plan({ API_KEY: SENTINEL }, folder), args: ["-e", SERVER] };
                },
            },
        );
    });

    it("runs from the agent's own plan with the arguments added, and is stopped after", async () => {
        const answer = await manager.withCommand("fake", ["cli", "app-server"], async (connection) => await connection.request<{ args: string[]; pid: number }>("hello", {}));

        expect(answer.args).toEqual(["cli", "app-server"]);
        await expectGone(answer.pid);
    });

    it("masks the person's variables in an error", async () => {
        const message = await messageOf(manager.withCommand("fake", [], async (connection) => await connection.request("fail", {})));

        expect(message).toContain("no: ");
        expect(message).not.toContain(SENTINEL);
    });
});

describe("a start nobody at this computer typed", () => {
    const withProject = (projectStanding: ManagerOptions["projectStanding"]) => {
        const spawn = vi.fn(spawnAgent);

        manager.killAll();
        manager = new AcpManager({
            appVersion: "9.9.9",
            onChange: () => {},
            plan: (_key, folder) => scratch.plan({}, folder),
            ...projectStanding !== undefined && { projectStanding },
            spawn,
            startupTimeoutMs: 8000,
        });

        return spawn;
    };
    const startOf = async (unwatched: boolean): Promise<string> =>
        await manager.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "s1", threadId: "t1", ...unwatched && { unwatched } });

    it("opens no session that has to ask with an agent nobody knows to ask, and any other as before", async () => {
        withProject(undefined);

        const remote = { folderId: "f1", sessionId: "s1", threadId: "t1" };

        await expect(manager.startSession("fake", "Fake", scratch.work, { ...remote, asks: true })).rejects.toThrow("could not be put in a mode in which it asks you first");
        await expect(manager.startSession("fake", "Fake", scratch.work, { ...remote, sessionId: "s2" })).resolves.toBe("s2");
    });

    // A hook or a server of the project runs as the agent's process starts, long before a prompt is judged.
    it("starts no process in a project that is not what the person accepted, and none where nobody can say", async () => {
        const standing = vi.fn(async (): Promise<"changed" | "same"> => "changed");
        const spawn = withProject(standing);

        await expect(startOf(true)).rejects.toThrow("that you have not seen in the Neore window as they are now");
        expect(standing).toHaveBeenCalledExactlyOnceWith("fake", scratch.work);
        expect(spawn).not.toHaveBeenCalled();

        const spawnUnknown = withProject(undefined);

        await expect(startOf(true)).rejects.toThrow("Neore could not look at all the files");
        expect(spawnUnknown).not.toHaveBeenCalled();
    });

    it("starts one in a project that is, and looks at none for what the person starts", async () => {
        const standing = vi.fn(async (): Promise<"changed" | "same"> => "same");
        const spawn = withProject(standing);

        await startOf(true);
        expect(spawn).toHaveBeenCalledOnce();
        expect(standing).toHaveBeenCalledOnce();

        const spawnTyped = withProject(async () => "changed");

        await startOf(false);
        expect(spawnTyped).toHaveBeenCalledOnce();
    });
});

describe("a chat that nobody typed the start of", () => {
    const CODEX = ["/x/node_modules/@agentclientprotocol/codex-acp/dist/index.js"];
    const remote = { folderId: "f1", sessionId: "s1", threadId: "t1", unwatched: true };
    /** What the agent was started with, or undefined when none was: the project is not what the person accepted. */
    const startWith = async (options: {
        alone?: ProjectAlone;
        isNoted?: boolean;
        standing?: () => Promise<"changed" | "same">;
        start: Partial<Parameters<AcpManager["startSession"]>[3]>;
    }) => {
        const started: SpawnPlan[] = [];
        const projectStanding = vi.fn(options.standing ?? (async () => "changed" as const));

        manager.killAll();
        manager = new AcpManager({
            appVersion: "9.9.9",
            onChange: () => {},
            originSessionStarted: (id) => options.isNoted === true && id === "saved",
            plan: async (_key, folder) => { return { ...(await scratch.plan({}, folder)), args: CODEX, env: { KEEP: "1" } }; },
            projectAlone: async () => options.alone,
            projectStanding,
            spawn: (plan) => {
                started.push(plan);

                throw new Error("started");
            },
        });

        let isRefused = false;

        try {
            await manager.startSession("fake", "Fake", scratch.work, { ...remote, ...options.start });
        } catch (error) {
            isRefused = error instanceof ProjectNotAcceptedError;
        }

        return { config: started[0]?.env.CODEX_CONFIG, env: started[0]?.env, isRefused, projectStanding };
    };
    const alone: ProjectAlone = { ask: [], deny: [], folders: ["/work"] };

    it("starts without the project's settings, whatever they are, and so does each later session of it", async () => {
        for (const asked of [{ startedByOrigin: true }, { nativeSessionId: "saved" }, { nativeSessionId: "saved", unwatched: false }]) {
            // eslint-disable-next-line no-await-in-loop -- one manager after the other
            const { config, env, projectStanding } = await startWith({ alone, isNoted: true, start: asked });

            expect(JSON.parse(config ?? "")).toMatchObject({ projects: { "/work": { trust_level: "untrusted" } }, web_search: "disabled" });
            expect(env).toMatchObject({ KEEP: "1" });
            expect(projectStanding).not.toHaveBeenCalled();
        }
    });

    it("is held to the project where that cannot be, as is one the person began", async () => {
        for (const options of [
            { start: { startedByOrigin: true } },
            { alone, start: {} },
            { alone, start: { nativeSessionId: "saved" } },
            // A fork is the person's own chat.
            { alone, isNoted: true, start: { forkSessionId: "saved", startedByOrigin: true } },
        ]) {
            // eslint-disable-next-line no-await-in-loop -- one manager after the other
            await expect(startWith(options)).resolves.toMatchObject({ env: undefined, isRefused: true });
        }
    });

    it("starts with web search off whatever nobody typed is to reach, also in a chat of the person's", async () => {
        const standing = async () => "same" as const;

        for (const asked of [{ startedByOrigin: true }, { nativeSessionId: "saved" }, { forkSessionId: "saved", startedByOrigin: true }]) {
            // eslint-disable-next-line no-await-in-loop -- one manager after the other
            const { config } = await startWith({ alone, standing, start: asked });

            expect(JSON.parse(config ?? "")).toMatchObject({ web_search: "disabled" });
        }
    });

    it("keeps its project settings for what the person starts", async () => {
        const { config, env } = await startWith({ alone, start: { unwatched: false } });

        expect(env).toBeDefined();
        expect(config).toBeUndefined();
    });
});

describe("an agent linked to a model server", () => {
    const linkTo = (links: Partial<NonNullable<ManagerOptions["links"]>> = {}) => {
        const close = vi.fn();
        const environments: Record<string, string>[] = [];

        manager.killAll();
        manager = new AcpManager({
            appVersion: "9.9.9",
            links: {
                isLinked: (key) => key === "fake",
                start: async () => {
                    return {
                        env: { API_KEY: "from-link", LINKED: "yes" },
                        link: { close, failure: undefined, listen: () => {}, ownTurn: () => {}, ready: async () => undefined },
                    };
                },
                ...links,
            },
            onChange: () => {},
            plan: (_key, folder) => scratch.plan({ API_KEY: SENTINEL }, folder),
            spawn: (plan, key, gateway) => {
                environments.push(plan.env);

                return spawnAgent(plan, key, gateway);
            },
            startupTimeoutMs: 8000,
        });

        return { close, environments };
    };

    it("gets the link's variables over its own, and gives its address back when the session ends", async () => {
        const { close, environments } = linkTo();
        const id = await start();

        expect(environments[0]).toMatchObject({ API_KEY: "from-link", LINKED: "yes" });
        expect(close).not.toHaveBeenCalled();
        await manager.close(id);
        expect(close).toHaveBeenCalledTimes(1);
    });

    it("is not started at all when its server cannot be given to it", async () => {
        const { environments } = linkTo({
            start: async () => {
                throw new Error("no server");
            },
        });

        expect(await messageOf(start())).toBe("no server");
        expect(environments).toHaveLength(0);
    });

    it("gets nothing for a probe, which takes no prompt", async () => {
        const { environments } = linkTo();

        await manager.probe("fake");
        expect(environments[0]).not.toHaveProperty("LINKED");
    });
});

describe("a session", () => {
    it("closes the session it still runs for a thread when the backend starts the next one in that thread", async () => {
        // The thread's session and one in another thread start together; the next start in the thread then sees both.
        const [first, other] = await Promise.all([
            manager.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-1", threadId: "thread-1" }),
            manager.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-3", threadId: "thread-2" }),
        ]);

        await idle(first);
        await idle(other);

        const second = await manager.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-2", threadId: "thread-1" });

        await idle(second);

        expect(snapshot(first).status).toBe("ended");
        // Only the thread's own earlier session is closed.
        expect(snapshot(other).status).toBe("idle");
        expect(scratch.violations()).toEqual([]);
    });

    it("tells the two lists of sessions apart: Neore's own agent's saved record, and the other makers' sessions", async () => {
        const listed: string[] = [];
        const others: string[] = [];

        manager.killAll();
        manager = make(
            {},
            {
                onAgentSession: (id) => {
                    others.push(id);
                },
                onSavedSession: (id) => {
                    listed.push(id);
                },
                plan: (key, folder) => {
                    // The same fake agent, registered as Neore's own for one key.
                    return { ...scratch.plan({}, folder), firstParty: key === "first" };
                },
            },
        );

        const own = await manager.startSession("first", "Neore", scratch.work);

        expect(others).toEqual([]);

        const other = await manager.startSession("fake", "Fake", scratch.work);

        await idle(own);
        await idle(other);

        // The agent's id, not the app's: the window names only the app's session.
        const record = manager.savedRecordOf(own);

        expect(record).not.toBe("");
        expect(record).not.toBe(own);
        expect(listed).toEqual([record]);
        // The other agent's own id, which its logs name, and not the app's.
        expect(others).toEqual(["fake-session-1"]);
        expect(snapshot(own).saved).toBe(true);
        expect(snapshot(other)).not.toHaveProperty("saved");
        expect(() => manager.savedRecordOf(other)).toThrow(NO_SAVED_RECORD);
        expect(() => manager.savedRecordOf("no-such-session")).toThrow("that session no longer exists");
        expect(scratch.violations()).toEqual([]);
    });

    it("starts a session whose id could not be listed, and says so in the log", async () => {
        const logged: string[] = [];

        manager.killAll();
        manager = new AcpManager({
            appVersion: "9.9.9",
            log: (message) => {
                logged.push(message);
            },
            onChange: () => {},
            onSavedSession: () => {
                throw new Error("the list could not be written");
            },
            plan: (_key, folder) => { return { ...scratch.plan({}, folder), firstParty: true }; },
            spawn: spawnAgent,
            startupTimeoutMs: 8000,
        });

        const id = await manager.startSession("first", "Neore", scratch.work);

        await idle(id);

        expect(snapshot(id).status).toBe("idle");
        expect(logged.some((line) => line.includes("could not be listed: the list could not be written"))).toBe(true);
        expect(scratch.violations()).toEqual([]);
    });

    it("knows a live session by its folder and by its thread, and not once it has ended", async () => {
        const id = await start();
        const other = await manager.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-9", threadId: "thread-9" });

        await idle(id);
        await idle(other);

        expect(manager.hasLiveSession(scratch.work, "nobody")).toBe(true);
        // Another folder, the same thread: still that thread's session.
        expect(manager.hasLiveSession("/somewhere/else", "thread-9")).toBe(true);
        expect(manager.hasLiveSession("/somewhere/else", "nobody")).toBe(false);

        await manager.close(other);
        await manager.close(id);

        expect(manager.hasLiveSession("/somewhere/else", "thread-9")).toBe(false);
        expect(manager.hasLiveSession(scratch.work, "nobody")).toBe(false);
    });

    it("starts the ninth run of a day: the agent that was quiet for longest goes, and none of a chat somebody wrote in", async () => {
        const clock = { ahead: 0 };
        const quiet: QuietRuns = new QuietRuns({
            now: () => Date.now() + clock.ahead,
            programs: { hasNew: async () => false },
            rest: async (run) => await manager.restQuiet(run),
            runs: () => manager.quietRuns(),
        });
        const origin: OriginPrompt = { kind: "unattended", leaves: () => undefined, name: "Nightly", project: async () => "same", refusal: () => undefined, source: "schedule" };

        manager.killAll();
        manager = make({}, { endQuietRun: async (isFull) => await quiet.makeRoom(isFull) });

        const typed = await start();
        const runs: string[] = [];

        await idle(typed);
        manager.send(typed, "hello");
        await idle(typed);

        for (let nth = 0; nth < 7; nth += 1) {
            // eslint-disable-next-line no-await-in-loop -- one after the other, so the first is the longest quiet
            const id = await start();

            // eslint-disable-next-line no-await-in-loop -- as above
            await idle(id);
            manager.send(id, "Update the packages", { origin });
            // eslint-disable-next-line no-await-in-loop -- as above
            await idle(id);
            runs.push(id);
        }

        clock.ahead = 9 * 60_000;
        await expect(start()).rejects.toThrow("at most 8 agents at once");

        clock.ahead = 11 * 60_000;

        const ninth = await start();

        await idle(ninth);
        expect([typed, ...runs].map((id) => snapshot(id).status)).toEqual(["idle", "ended", "idle", "idle", "idle", "idle", "idle", "idle"]);
    });

    it("ends the sessions of a thread and of a folder, waits until their agents are gone, and leaves any other alone", async () => {
        const kept = await start();
        const gone = await manager.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-9", threadId: "thread-9" });

        await idle(kept);
        await idle(gone);

        await expect(manager.closeSessionsIn("/somewhere/else", "thread-9")).resolves.toBe(true);
        expect(snapshot(gone).status).toBe("ended");
        expect(snapshot(kept).status).toBe("idle");
        // Nothing is left to end: asked again, it says the same.
        await expect(manager.closeSessionsIn("/somewhere/else", "thread-9")).resolves.toBe(true);

        await expect(manager.closeSessionsIn(scratch.work, "nobody")).resolves.toBe(true);
        expect(snapshot(kept).status).toBe("ended");
    });

    it("counts as working while a turn runs, and not once it is stopped", async () => {
        const id = await start();

        await idle(id);

        expect(manager.isWorking()).toBe(false);

        // An idle agent holds its memory: a load warning may still name it.
        const listed = { agentName: expect.any(String), commandsEnded: 0, pids: [expect.any(Number)], sessionId: id };

        expect(manager.agentProcesses()).toStrictEqual([{ ...listed, busy: false }]);

        manager.send(id, "hang");

        expect(manager.isWorking()).toBe(true);
        expect(manager.agentProcesses()).toStrictEqual([{ ...listed, busy: true, turnId: expect.any(String) }]);

        await manager.close(id);

        expect(manager.isWorking()).toBe(false);
        expect(manager.agentProcesses()).toStrictEqual([]);
    });

    it("still holds the folder of an ended session until its process has exited, and tells the app when it has", async () => {
        const held: number[] = [];
        const watched: { manager?: AcpManager } = {};

        manager.killAll();
        manager = make(
            {},
            {
                onChange: () => {
                    held.push(watched.manager?.holdingCount() ?? -1);
                },
            },
        );
        watched.manager = manager;

        const id = await start();

        await idle(id);
        held.length = 0;

        const closing = manager.close(id);

        // The status flips at once; the agent's process is still stopping (SIGTERM, then a grace period).
        expect(snapshot(id).status).toBe("ended");
        expect(manager.hasLiveSession(scratch.work, "nobody")).toBe(true);
        expect(manager.holdingCount()).toBe(1);

        await closing;

        expect(manager.hasLiveSession(scratch.work, "nobody")).toBe(false);
        expect(manager.holdingCount()).toBe(0);
        // The change that says the process is gone reaches the app's callback (it is coalesced), with the count already down.
        await expect.poll(() => held.at(-1), { timeout: 2000 }).toBe(0);
    });

    describe("the core's list of open sessions", () => {
        const withList = (opened = true): { closed: ReturnType<typeof vi.fn>; opened: ReturnType<typeof vi.fn>; target: AcpManager } => {
            const closed = vi.fn();
            const reported = vi.fn(() => opened);
            const target = new AcpManager({
                appVersion: "9.9.9",
                cancelGraceMs: CANCEL_ANSWERED_MS,
                onChange: () => {},
                openSessions: { closed, opened: reported },
                plan: (_key, folder) => scratch.plan({}, folder),
                spawn: spawnAgent,
                startupTimeoutMs: 8000,
            });

            return { closed, opened: reported, target };
        };

        it("opens a session the backend started once its agent answered, and closes it when it ends", async () => {
            const { closed, opened, target } = withList();
            const id = await target.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-1", threadId: "thread-1" });

            expect(opened).toHaveBeenCalledExactlyOnceWith("session-1");
            expect(closed).not.toHaveBeenCalled();

            await target.close(id);

            expect(closed).toHaveBeenCalledWith("session-1");
            target.killAll();
        });

        it("closes a session whose agent crashed in the middle of a turn, once", async () => {
            const { closed, opened, target } = withList();
            const id = await target.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-1", threadId: "thread-1" });

            expect(opened).toHaveBeenCalledExactlyOnceWith("session-1");

            target.send(id, "die");
            await expect.poll(() => target.snapshot(id).status, { timeout: 8000 }).toBe("ended");
            await expect.poll(() => closed.mock.calls.length, { timeout: 8000 }).toBe(1);

            // The ended session is forgotten here, and the core is not told a second time.
            target.remove(id);
            expect(closed).toHaveBeenCalledExactlyOnceWith("session-1");
            target.killAll();
        });

        it("tells the core of a second start under the same id when that one ends too", async () => {
            const { closed, target } = withList();
            const first = await target.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-1", threadId: "thread-1" });

            await target.close(first);
            expect(closed).toHaveBeenCalledTimes(1);

            const second = await target.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-1", threadId: "thread-1" });

            await target.close(second);
            expect(closed).toHaveBeenCalledTimes(2);
            target.killAll();
        });

        it("never reports a session typed on this computer: only a backend start is announced to the core", async () => {
            const { opened, target } = withList();

            await target.startSession("fake", "Fake", scratch.work);

            expect(opened).not.toHaveBeenCalled();
            target.killAll();
        });

        it("closes a session whose start failed and never opens it", async () => {
            const closed = vi.fn();
            const opened = vi.fn(() => true);
            const bad = { args: [], command: "neore-no-such-agent", cwd: scratch.dir, env: { PATH: "/nonexistent" }, firstParty: false, gatewayRoute: false, scratch: false, secretNames: [] };
            const target = new AcpManager({
                appVersion: "9.9.9",
                onChange: () => {},
                openSessions: { closed, opened },
                plan: () => bad,
                spawn: spawnAgent,
                startupTimeoutMs: 8000,
            });

            await expect(target.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-9", threadId: "thread-9" })).rejects.toThrow(MISSING_COMMAND);
            expect(opened).not.toHaveBeenCalled();
            expect(closed).toHaveBeenCalledWith("session-9");
        });
    });

    it("ends a turn the agent says it could not answer as failed, keeps the session and answers the next prompt", async () => {
        const id = await start();

        manager.send(id, "failmeta");
        await idle(id);

        expect(snapshot(id).turns[0]).toMatchObject({ stopReason: "failed", text: "The model could not answer" });
        expect(snapshot(id).status).toBe("idle");

        manager.send(id, "hello");
        await expect.poll(() => snapshot(id).turns[1]?.stopReason, { timeout: 8000 }).toBe("end_turn");

        expect(snapshot(id).turns[1]).toMatchObject({ text: "Hello world" });
        expect(scratch.violations()).toEqual([]);
    });

    it("answers a prompt", async () => {
        const id = await start();

        manager.send(id, "hello");
        await idle(id);

        expect(snapshot(id).turns[0]).toMatchObject({ stopReason: "end_turn", text: "Hello world", user: "hello" });
        expect(scratch.violations()).toEqual([]);
        // The host advertises no file system and no terminal.
        const init = scratch.log().find((entry) => entry.received?.method === "initialize");

        expect(init?.received?.params).toMatchObject({
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            protocolVersion: 1,
        });
        expect(scratch.log().find((entry) => entry.sessionNew !== undefined)?.sessionNew).toEqual({ cwd: scratch.work, mcpServers: [] });
    });

    it("queues a prompt sent while busy and sends it after the first ends, in order", async () => {
        const id = await start();

        manager.send(id, "slow");
        expect(manager.send(id, "echo second")).toEqual({ position: 1, status: "queued" });
        expect(manager.send(id, "echo third")).toEqual({ position: 2, status: "queued" });
        await expect.poll(() => snapshot(id).turns.length, { timeout: 8000 }).toBe(3);
        await idle(id);

        expect(snapshot(id).turns.map((turn) => turn.text)).toEqual(["working", "second", "third"]);
        expect(scratch.log().flatMap((entry) => (entry.prompt === undefined ? [] : [entry.prompt]))).toEqual(["slow", "echo second", "echo third"]);
        expect(scratch.violations()).toEqual([]);
    });

    it("refuses, rather than drops, a prompt when the queue is full", async () => {
        const id = await start();

        manager.send(id, "hang");

        for (let i = 0; i < 8; i += 1) {
            manager.send(id, `echo ${String(i)}`);
        }

        expect(() => manager.send(id, "echo overflow")).toThrow("already waiting");
        expect(snapshot(id).queued).toHaveLength(8);
    });

    it("ends every open tool call and the queue on cancel, and a late update cannot revive a call", async () => {
        const target = make({ FAKE_AGENT_LATE_TOOL: "1" });
        const id = await start(target);

        target.send(id, "tool");
        await expect.poll(() => snapshot(id, target).turns[0]?.tools[0]?.status).toBe("in_progress");
        target.send(id, "echo never");
        target.cancel(id);

        expect(snapshot(id, target).queued).toEqual([]);
        expect(snapshot(id, target).turns[0].tools[0].status).toBe("cancelled");

        await idle(id, target);

        const finished = snapshot(id, target);

        expect(finished.turns).toHaveLength(1);
        expect(finished.turns[0]).toMatchObject({ stopReason: "cancelled" });
        // The agent sent `in_progress` for the call after the cancel: it stays cancelled.
        expect(finished.turns[0].tools.map((tool) => tool.status)).toEqual(["cancelled"]);
        // Stop released nothing later.
        expect(scratch.log().flatMap((entry) => (entry.prompt === undefined ? [] : [entry.prompt]))).toEqual(["tool"]);
        expect(scratch.log().filter((entry) => entry.cancel !== undefined)).toHaveLength(1);
        expect(scratch.violations()).toEqual([]);
        target.killAll();
    });

    it("ends an agent that ignores a cancel, killing its tools with it", async () => {
        const target = make({ FAKE_AGENT_IGNORE_CANCEL: "1" }, { cancelGraceMs: 200 });
        const id = await start(target);

        target.send(id, "child");
        await expect.poll(() => snapshot(id, target).turns[0]?.text, { timeout: 8000 }).toMatch(PID_PREFIX);

        const pid = Number(PID.exec(snapshot(id, target).turns[0].text)?.[1]);

        expect(alive(pid)).toBe(true);
        target.cancel(id);
        await expect.poll(() => snapshot(id, target).status, { timeout: 8000 }).toBe("ended");

        expect(snapshot(id, target).endReason).toContain("did not stop");
        expect(snapshot(id, target).turns[0].tools.every((tool) => tool.status === "cancelled")).toBe(true);
        await expectGone(pid);
    });
});

describe("the end of a turn, with a real process", () => {
    it("holds a queued prompt until the response, even when the work looks finished earlier", async () => {
        const id = await start();

        manager.send(id, "early");
        await expect.poll(() => snapshot(id).turns[0]?.tools[0]?.status).toBe("completed");
        manager.send(id, "echo after");
        await idle(id);
        await expect.poll(() => snapshot(id).turns.length).toBe(2);
        await idle(id);

        expect(snapshot(id).turns.map((turn) => turn.text)).toEqual(["all done", "after"]);
        // The fake agent records a violation for a second prompt while one is running.
        expect(scratch.violations()).toEqual([]);
    });

    it("shows what trails the response in a turn of the agent's own, and ends the call it reports in the turn that made it", async () => {
        const id = await start();

        manager.send(id, "late");
        await expect.poll(() => snapshot(id).turns[1]?.text, { timeout: 8000 }).toBe(" (late)");

        expect(snapshot(id).status).toBe("busy");
        expect(snapshot(id).turns[0]).toMatchObject({ stopReason: "end_turn", text: "" });
        expect(snapshot(id).turns[0].tools[0].status).toBe("completed");
        expect(snapshot(id).turns[1]).toMatchObject({ own: true, tools: [], user: "" });

        // Stopped like any other turn, and the session goes on.
        manager.cancel(id);
        await idle(id);
        expect(snapshot(id).turns[1].stopReason).toBe("cancelled");
        expect(scratch.violations()).toEqual([]);
    });
});

describe("an agent that answers a prompt with an error", () => {
    it("fails that turn and keeps the session and its process for the next message", async () => {
        const id = await start();

        manager.send(id, "fail");
        await expect.poll(() => snapshot(id).turns[0]?.stopReason, { timeout: 8000 }).toBe("failed");
        await idle(id);

        manager.send(id, "pid");
        await idle(id);
        await expect.poll(() => snapshot(id).turns.length).toBe(2);

        const agentPid = Number(AGENT_PID.exec(snapshot(id).turns[1].text)?.[1]);

        expect(snapshot(id).endReason).toBeUndefined();
        expect(alive(agentPid)).toBe(true);
        await manager.closeIdle(id);
        await expectGone(agentPid);
        manager.remove(id);
        expect(manager.list()).toEqual([]);
    });
});

describe("an approval that is taken away", () => {
    const view = (consents: { agentKey: string; folderPath: string }[], agents = ["fake"]) => {
        return {
            agents: agents.map((key) => {
                return { args: [], command: "x", envNames: [], firstParty: false, install: null, key, label: key, program: null };
            }),
            consents: consents.map((consent) => {
                return { ...consent, folderId: "f", folderLabel: "work" };
            }),
        };
    };

    it.each([
        ["a revoked folder", () => view([])],
        ["a removed agent", () => view([{ agentKey: "fake", folderPath: "" }], [])],
        ["another folder's approval only", () => view([{ agentKey: "fake", folderPath: "/elsewhere" }])],
    ])("ends the running session and its process after %s", async (_name, next) => {
        const id = await start();

        manager.send(id, "pid");
        await idle(id);

        const agentPid = Number(AGENT_PID.exec(snapshot(id).turns[0].text)?.[1]);

        expect(alive(agentPid)).toBe(true);
        await manager.closeUnapproved(next());
        expect(snapshot(id).status).toBe("ended");
        await expectGone(agentPid);
    });

    it("leaves a session its approval still covers", async () => {
        const id = await start();

        await manager.closeUnapproved(view([{ agentKey: "fake", folderPath: scratch.work }]));
        expect(snapshot(id).status).toBe("idle");
    });

    // The session works in `scratch.work`, which these views name as the registered worktree of an approved folder `/repo`.
    describe("of a session in a worktree", () => {
        const worktree = (folderId: string) => {
            return { branch: "neore/0a1b2c3d", containerDev: "1", containerIno: "2", createdAt: 1, folderId, id: "0a1b2c3d", path: scratch.work, threadId: "t" };
        };
        const covered = (changes: { consents?: { agentKey: string; folderPath: string }[]; switchedOn?: boolean; worktrees?: ReturnType<typeof worktree>[] } = {}) => {
            return {
                ...view(changes.consents ?? [{ agentKey: "fake", folderPath: "/repo" }]),
                folderFeatures: changes.switchedOn === false ? {} : ({ f: { worktrees: true } } as Record<string, { worktrees: boolean }>),
                worktrees: changes.worktrees ?? [worktree("f")],
            };
        };

        it("stays open while the folder's switch is on and the worktree is registered", async () => {
            const id = await start();

            await manager.closeUnapproved(covered());
            expect(snapshot(id).status).toBe("idle");
        });

        it.each([
            ["the switch is turned off", () => covered({ switchedOn: false })],
            ["the worktree is forgotten", () => covered({ worktrees: [] })],
            ["the folder's approval is revoked", () => covered({ consents: [] })],
            ["another agent holds the approval", () => covered({ consents: [{ agentKey: "other", folderPath: "/repo" }] })],
            ["the entry names another folder", () => covered({ worktrees: [worktree("g")] })],
        ])("ends when %s", async (_name, next) => {
            const id = await start();

            await manager.closeUnapproved(next());
            expect(snapshot(id).status).toBe("ended");
        });
    });
});

describe("a version probe", () => {
    it("reads the handshake and opens no session", async () => {
        const result = await manager.probe("fake");

        expect(result).toEqual({ agentName: "Fake Agent", agentVersion: "1.2.3", protocolVersion: 1 });
        expect(scratch.methods()).toEqual(["initialize"]);
        expect(scratch.violations()).toEqual([]);
        // The probe ran in the scratch folder, with no folder asked for.
        expect(plans[plans.length - 1]?.folder).toBeNull();
        expect(manager.list()).toEqual([]);
    });

    it("removes the scratch folder the core made for it, and only that", async () => {
        const made = path.join(scratch.dir, "probe-folder");

        mkdirSync(made);

        const plan = (): SpawnPlan => {
            return { ...scratch.plan({}, null), cwd: made, firstParty: false, gatewayRoute: false, scratch: true };
        };
        const target = make({}, { plan });

        await target.probe("fake");
        expect(existsSync(made)).toBe(false);
        // A plan that did not make its folder keeps it.
        await manager.probe("fake");
        expect(existsSync(scratch.dir)).toBe(true);
    });

    it.each([
        ["2", "too new"],
        ["0", "too old"],
    ])("refuses an agent on protocol version %s (%s) and opens no session", async (version, words) => {
        const target = make({ FAKE_AGENT_VERSION: version });

        await expect(target.probe("fake")).rejects.toThrow(words);
        await expect(start(target)).rejects.toThrow(words);
        expect(scratch.methods().filter((method) => method === "session/new")).toEqual([]);
        expect(target.list().map((session) => session.status)).toEqual(["ended"]);
        target.killAll();
    });

    it("tells the user to sign in with the agent's own tool when the agent asks for a login", async () => {
        const target = make({ FAKE_AGENT_AUTH: "1" });
        const failure = start(target);

        await expect(failure).rejects.toThrow("Sign in with the agent's own login command");
        // Callers tell "not signed in" from other failures by the type, after a session start and after `withAgent`.
        await expect(failure).rejects.toBeInstanceOf(AgentSignedOutError);
        await expect(target.withAgent("fake", scratch.work, {}, async ({ connection }) => await openNewSession(connection, scratch.work))).rejects.toBeInstanceOf(
            AgentSignedOutError,
        );
        target.killAll();
    });

    it("keeps the capability report of an agent whose start failed after the handshake", async () => {
        const target = make({ FAKE_AGENT_AUTH: "1" });

        await expect(start(target)).rejects.toThrow("Sign in with the agent's own login command");
        expect(Object.keys(target.allReports())).toEqual(["fake"]);
        target.killAll();
    });
});

describe("quitting", () => {
    it("kills the agent and everything it started", async () => {
        const id = await start();

        manager.send(id, "child");
        await expect.poll(() => snapshot(id).turns[0]?.text, { timeout: 8000 }).toMatch(PID_PREFIX);

        const grandchild = Number(PID.exec(snapshot(id).turns[0].text)?.[1]);

        expect(alive(grandchild)).toBe(true);
        manager.killAll();
        await expectGone(grandchild);
        await expect.poll(() => snapshot(id).status, { timeout: 8000 }).toBe("ended");
    });
});

describe("an agent that crashes", () => {
    it("takes nothing with it that it started: its tools are killed too, and so at quit", async () => {
        const id = await start();

        manager.send(id, "child");
        await expect.poll(() => snapshot(id).turns[0]?.text, { timeout: 8000 }).toMatch(PID_PREFIX);

        const [, grandchild, agentPid] = PID_AND_AGENT.exec(snapshot(id).turns[0].text) ?? [];

        expect(alive(Number(grandchild))).toBe(true);
        process.kill(Number(agentPid), "SIGKILL");
        await expectGone(Number(grandchild));
        await expect.poll(() => snapshot(id).status, { timeout: 8000 }).toBe("ended");
        // Quit after the crash has nothing left to kill, and does not fail.
        manager.killAll();
    });
});

describe("the environment", () => {
    it("is exactly the plan's: nothing is inherited from the app", async () => {
        vi.stubEnv("NEORE_LEAK", "from-the-app");
        vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
        vi.stubEnv("SHLVL", "41");

        const target = make({ ONLY_FOR_THIS_AGENT: "yes" });
        const id = await start(target);

        target.send(id, "env");
        await idle(id, target);

        const env = JSON.parse(snapshot(id, target).turns[0].text) as Record<string, string>;
        // macOS adds __CF_USER_TEXT_ENCODING to every process it starts, and bash as the Linux launch `sh` (Arch, Fedora;
        // not dash) exports its own SHLVL, re-set on `exec`; neither is the app's.
        const names = Object.keys(env).filter((name) => name !== "__CF_USER_TEXT_ENCODING" && name !== "SHLVL");

        expect(new Set(names)).toEqual(new Set(["FAKE_AGENT_LOG", "ONLY_FOR_THIS_AGENT", "PATH"]));
        // The shell's own count starts from nothing (0, or 1 for a bash that counts itself); the app's 41 would read 41 or 42.
        expect(["0", "1"]).toContain(env.SHLVL ?? "0");
        target.killAll();
    });
});

describe("secrets in variables", () => {
    it("never reach a console line, an error or the window's snapshot", async () => {
        const consoles = (["debug", "error", "info", "log", "warn"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
        const stdout = vi.spyOn(process.stdout, "write");
        const stderr = vi.spyOn(process.stderr, "write");
        const target = make({ API_KEY: SENTINEL });
        // A start that fails while the agent echoes its environment to stderr.
        const crashing = make({ API_KEY: SENTINEL, FAKE_AGENT_FAIL_INIT: "1" });

        // The failing start, the failing probe and the session that will crash are independent: they start together.
        const [startFailure, probeFailure, id] = await Promise.all([
            messageOf(crashing.startSession("fake", "Fake", scratch.work)),
            messageOf(crashing.probe("fake")),
            start(target),
        ]);
        const failures = [startFailure, probeFailure];

        // A crash in the middle of a turn, while the session that will exit normally starts.
        target.send(id, "die");

        const [normal] = await Promise.all([start(target), expect.poll(() => snapshot(id, target).status, { timeout: 8000 }).toBe("ended")]);

        target.send(normal, "hello");
        await idle(normal, target);
        await target.close(normal);

        const everything = JSON.stringify([failures, target.list(), consoles.flatMap((spy) => spy.mock.calls), stdout.mock.calls, stderr.mock.calls]);

        expect(failures.every((message) => message !== "")).toBe(true);
        expect(everything).not.toContain(SENTINEL);
        // The scrubbed text is still informative.
        expect(target.list().find((session) => session.id === id)?.endReason).toContain("dying, env=");
        expect(target.list().find((session) => session.id === id)?.endReason).toContain("***");
        target.killAll();
        crashing.killAll();
    });
});

describe("an agent that echoes its environment in a reply", () => {
    it("is scrubbed in the turn text, and the built variables stay readable", async () => {
        const target = make({ API_KEY: SENTINEL });
        const id = await start(target);

        target.send(id, "env");
        await idle(id, target);

        const { text } = snapshot(id, target).turns[0];

        expect(text).not.toContain(SENTINEL);
        expect(text).toContain('"API_KEY":"***"');
        expect(text).toContain(JSON.stringify(scratch.logFile).slice(1, -1));
        target.killAll();
    });
});

describe("an agent that quotes its environment in an error", () => {
    it("is scrubbed in the thrown message, the cause and the window's snapshot", async () => {
        const target = make({ API_KEY: SENTINEL, FAKE_AGENT_SESSION_ERROR: "1" });
        let caught: Error | undefined;

        try {
            await start(target);
        } catch (error) {
            caught = error as Error;
        }

        expect(caught?.message).toBeTruthy();
        expect(caught?.message).not.toContain(SENTINEL);
        expect(caught?.cause).toBeUndefined();
        expect(JSON.stringify(target.list())).not.toContain(SENTINEL);
        expect(JSON.stringify(target.list())).toContain("***");
        target.killAll();
    });
});

describe("a start the computer's terminal check refuses", () => {
    it("stops the agent it spawned, and still reports the refusal", async () => {
        const spawned: { pid: number | undefined }[] = [];
        const target = new AcpManager({
            appVersion: "9.9.9",
            cancelGraceMs: CANCEL_ANSWERED_MS,
            onChange: () => {},
            plan: (_key, folder) => scratch.plan({}, folder),
            spawn: (plan, key) => {
                const child = spawnAgent(plan, key);

                spawned.push(child);

                return child;
            },
            startupTimeoutMs: 8000,
            terminals: {
                available: () => {
                    throw new Error("the terminal check failed");
                },
                kill: () => {},
                output: () => {
                    return { exitStatus: null, output: "", truncated: false };
                },
                release: () => {},
                start: async () => 0,
                wait: async () => {
                    return { exitCode: null, signal: null };
                },
            } as never,
        });

        expect(await messageOf(target.startSession("fake", "Fake", scratch.work))).toBe("the terminal check failed");
        expect(spawned).toHaveLength(1);
        await expectGone(spawned[0]?.pid ?? -1);
    });
});

describe("unsupported platforms and missing commands", () => {
    it("explains a command that does not exist", async () => {
        const target = make(
            {},
            {
                plan: () => {
                    return { args: [], command: "neore-no-such-agent", cwd: scratch.dir, env: { PATH: "/nonexistent" }, firstParty: false, gatewayRoute: false, scratch: false, secretNames: [] };
                },
            },
        );

        await expect(target.probe("missing")).rejects.toThrow(MISSING_COMMAND);
    });
});

describe("an agent the platform cannot run", () => {
    const build = (registered: Pick<SpawnPlan, "firstParty">, platform: NodeJS.Platform) => new AcpManager({
            appVersion: "9.9.9",
            cancelGraceMs: CANCEL_ANSWERED_MS,
            onChange: () => {},
            plan: (key, folder) => {
                const plan = scratch.plan({}, folder);

                plans.push({ env: plan.env, folder, key });

                return plan;
            },
            platform,
            registered: () => registered,
            spawn: spawnAgent,
            startupTimeoutMs: 8000,
        });
    const other = { firstParty: false };

    it("is refused from its registered flag before anything is planned or closed, with no view of the approvals read yet", async () => {
        const target = build(other, "win32");
        const planned = plans.length;

        expect(await messageOf(target.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "s2", threadId: "thread-1" }))).toBe(UNSUPPORTED_ON_WINDOWS);
        expect(await messageOf(target.probe("fake"))).toBe(UNSUPPORTED_ON_WINDOWS);
        // No plan was made for either.
        expect(plans).toHaveLength(planned);
        target.killAll();
    });

    it("keeps the session the thread already has when the refused start comes from the same manager", async () => {
        const options = { platform: "linux" as NodeJS.Platform, registered: other };
        const target = new AcpManager({
            appVersion: "9.9.9",
            cancelGraceMs: CANCEL_ANSWERED_MS,
            onChange: () => {},
            plan: (_key, folder) => scratch.plan({}, folder),
            get platform() {
                return options.platform;
            },
            registered: () => options.registered,
            spawn: spawnAgent,
            startupTimeoutMs: 8000,
        });
        const first = await target.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "s1", threadId: "thread-1" });

        options.platform = "win32";

        expect(await messageOf(target.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "s2", threadId: "thread-1" }))).toBe(UNSUPPORTED_ON_WINDOWS);
        expect(target.snapshot(first).status).toBe("idle");
        target.killAll();
    });

    it("is refused from its plan when the registration looked fine", async () => {
        const target = build({ firstParty: true }, "win32");
        const planned = plans.length;

        expect(await messageOf(target.startSession("fake", "Fake", scratch.work))).toBe(UNSUPPORTED_ON_WINDOWS);
        expect(plans).toHaveLength(planned + 1);
        target.killAll();
    });
});

/** A promise that stays pending until `open` is called. */
const gate = (): { open: () => void; opened: Promise<void> } => {
    let open: () => void = () => {};
    const opened = new Promise<void>((resolve) => {
        open = () => {
            resolve();
        };
    });

    return { open, opened };
};

describe("a sign-out of an agent", () => {
    it("waits for an import of that agent that is running, and refuses a new one meanwhile", async () => {
        const target = make({});
        const finish = gate();
        const running = target.usingAgent("fake", async () => await finish.opened);
        let signedOut = false;
        const hold = target.holdingAgent("fake", async () => {
            signedOut = true;
        });

        // The sign-out has begun: it must not run while the import still holds the agent's connection.
        await Promise.resolve();
        expect(await messageOf(target.usingAgent("fake", async () => {}))).toContain("being signed out");
        expect(signedOut).toBe(false);

        finish.open();
        await running;
        await hold;

        expect(signedOut).toBe(true);
        target.killAll();
    });

    it("refuses only the updates that would change the account being signed out", async () => {
        const target = make({});
        const finish = gate();
        const hold = target.holdingAgent("fake", async () => await finish.opened);
        const refused = (update: AcpUpdate): string => {
            try {
                target.refuseUpdateWhileSigningOut(update);

                return "";
            } catch (error) {
                return (error as Error).message;
            }
        };

        expect(refused({ agentKey: "fake", folder: "/work", op: "grant" })).toBe("");
        expect(refused({ agentKey: "fake", folderId: "f1", op: "revoke" })).toBe("");
        expect(refused({ agentKey: "other", name: "TOKEN", op: "setEnv", value: "v" })).toBe("");
        expect(refused({ key: "other", op: "removeAgent" })).toBe("");
        expect(refused({ args: [], command: "x", key: "fake", label: "Fake", op: "saveAgent" })).toContain("being signed out");
        expect(refused({ agentKey: "fake", name: "TOKEN", op: "removeEnv" })).toContain("being signed out");
        expect(refused({ name: "TOKEN", op: "setEnv", value: "v" })).toContain("being signed out");
        // The core reads a `null` key as "all agents".
        expect(refused({ agentKey: null, name: "TOKEN", op: "setEnv", value: "v" } as unknown as AcpUpdate)).toContain("being signed out");

        finish.open();
        await hold;
        target.killAll();
    });
});

describe("keeping the computer awake during a turn", () => {
    it("holds a sleep inhibitor from a turn's start to its end, and releases it when the agent is killed", async () => {
        const live = new Set<number>();
        let next = 1;
        const lock = new SleepLock({
            isStarted: (id) => live.has(id),
            start: () => {
                const id = next;

                next += 1;
                live.add(id);

                return id;
            },
            stop: (id) => {
                live.delete(id);
            },
        });
        const awake = new AcpManager({
            appVersion: "9.9.9",
            onChange: () => {},
            plan: (key, folder) => scratch.plan({}, folder),
            sleepLock: lock,
            spawn: spawnAgent,
            startupTimeoutMs: 8000,
        });

        try {
            const id = await awake.startSession("fake", "Fake", scratch.work);

            expect(live.size).toBe(0);

            awake.send(id, "slow");
            expect(live.size).toBe(1);

            await expect.poll(() => awake.snapshot(id).status, { timeout: 8000 }).toBe("idle");
            expect(live.size).toBe(0);

            awake.send(id, "hang");
            expect(live.size).toBe(1);

            awake.killAll();
            expect(live.size).toBe(0);
        } finally {
            awake.killAll();
        }
    });

    it("holds the inhibitor for a prompt sent during the pause after a cancel, from the moment it is queued", async () => {
        const live = new Set<number>();
        let next = 1;
        const lock = new SleepLock({
            isStarted: (id) => live.has(id),
            start: () => {
                const id = next;

                next += 1;
                live.add(id);

                return id;
            },
            stop: (id) => {
                live.delete(id);
            },
        });
        const awake = new AcpManager({
            appVersion: "9.9.9",
            onChange: () => {},
            plan: (key, folder) => scratch.plan({}, folder),
            sleepLock: lock,
            spawn: spawnAgent,
            startupTimeoutMs: 8000,
        });

        try {
            const id = await awake.startSession("fake", "Fake", scratch.work);

            awake.send(id, "tool");
            expect(live.size).toBe(1);

            awake.cancelTurn(id, awake.snapshot(id).turns[0].id);
            await expect.poll(() => awake.snapshot(id).turns[0]?.stopReason, { timeout: 8000 }).toBe("cancelled");
            expect(live.size).toBe(0);

            // The session is idle for the pause after the cancel: a prompt sent now waits for it, and holds the lock at once.
            const queued = awake.send(id, "echo after");

            expect(queued.status).toBe("queued");
            expect(live.size).toBe(1);

            await expect.poll(() => awake.snapshot(id).status, { timeout: 8000 }).toBe("idle");
            expect(live.size).toBe(0);
        } finally {
            awake.killAll();
        }
    });
});

describe("starts that wait for their plan", () => {
    it("ask for the places of deleted chats before one is refused, and closing one never cuts a running turn", async () => {
        let asked = 0;
        const target = make(
            {},
            {
                freePlaces: async () => {
                    asked += 1;
                    await Promise.all(target.summaries().map(async (session) => await target.closeIdle(session.id)));
                },
            },
        );

        try {
            const ids: string[] = [];

            for (let index = 0; index < 8; index += 1) {
                // eslint-disable-next-line no-await-in-loop -- one at a time: eight processes at once make a slow machine time out
                ids.push(await start(target));
            }

            const [busy = ""] = ids;

            await idle(busy, target);
            expect(asked).toBe(0);
            target.send(busy, "perm 1");
            await expect.poll(() => snapshot(busy, target).status).toBe("busy");
            await start(target);

            expect(asked).toBe(1);
            expect(snapshot(busy, target).status).not.toBe("ended");
            expect(ids.slice(1).every((id) => snapshot(id, target).status === "ended")).toBe(true);
        } finally {
            target.killAll();
        }
    });

    it("hold their place, so overlapping starts cannot pass the session limit together", async () => {
        const target = make({}, { plan: () => new Promise<SpawnPlan>(() => {}) });

        for (let index = 0; index < 8; index += 1) {
            // eslint-disable-next-line unicorn/prefer-await -- the start never settles in this test; only the limit is under test
            target.startSession("fake", "Fake", scratch.work).catch(() => {});
        }

        await expect(target.startSession("fake", "Fake", scratch.work)).rejects.toThrow("at most");
    });

    it("plan again when approvals were revoked while the plan was being made", async () => {
        const calls: number[] = [];
        const bad = { args: [], command: "neore-no-such-agent", cwd: scratch.dir, env: { PATH: "/nonexistent" }, firstParty: false, gatewayRoute: false, scratch: false, secretNames: [] };
        const target = make(
            {},
            {
                plan: async () => {
                    calls.push(calls.length);

                    if (calls.length === 1) {
                        await target.closeUnapproved({ agents: [], consents: [] });
                    }

                    return bad;
                },
            },
        );

        await expect(target.startSession("fake", "Fake", scratch.work)).rejects.toThrow(MISSING_COMMAND);
        expect(calls).toHaveLength(2);
    });

    it("closes a session whose approval is revoked right after its plan was checked", async () => {
        let revoking: Promise<void> | undefined;
        const target = make(
            {},
            {
                plan: async (_key, folder) => {
                    // Queued before the manager awaits the plan; it queues the revocation, which so runs right after the
                    // manager's check of this plan, before anything else of the start.
                    queueMicrotask(() => {
                        queueMicrotask(() => {
                            revoking ??= target.closeUnapproved({ agents: [], consents: [] });
                        });
                    });

                    return scratch.plan({}, folder);
                },
            },
        );
        const started = messageOf(target.startSession("fake", "Fake", scratch.work));

        await vi.waitFor(() => expect(revoking).toBeDefined());
        await revoking;
        await started;

        // The check passed: the session was started, and the revocation behind it closed it.
        expect(target.summaries()).toHaveLength(1);
        expect(target.summaries().every((summary) => summary.status === "ended")).toBe(true);
    });

    it("starts no probe once the server's removal began while its plan was made", async () => {
        const target = make(
            {},
            {
                plan: (_key, folder) => {
                    target.refuse();

                    return scratch.plan({}, folder);
                },
            },
        );

        await expect(target.probe("fake")).rejects.toThrow("being removed");
    });

    it("removes the scratch folder of a probe plan it drops, on a retry and at the retry limit", async () => {
        const made: string[] = [];
        const target = make(
            {},
            {
                plan: async () => {
                    const cwd = await mkdtemp(path.join(scratch.dir, "probe-"));

                    made.push(cwd);
                    await target.closeUnapproved({ agents: [], consents: [] });

                    return { args: [], command: "neore-no-such-agent", cwd, env: { PATH: "/nonexistent" }, firstParty: false, gatewayRoute: false, scratch: true, secretNames: [] };
                },
            },
        );

        await expect(target.startSession("fake", "Fake", scratch.work)).rejects.toThrow("approvals changed");
        expect(made).toHaveLength(4);
        expect(made.every((folder) => !existsSync(folder))).toBe(true);
    });

    it("is not held up by updates of other agents or of this one's unrelated settings during a slow plan", async () => {
        const calls: number[] = [];
        const cwd = scratch.dir;
        const unrelated = { agents: [{ args: [], command: "other", envNames: [], firstParty: false, install: null, key: "other", label: "Other", program: null }], consents: [] };
        const mine = { args: [], command: "fake", envNames: [], firstParty: false, install: null, key: "fake", label: "Fake", program: null };
        const target = make(
            {},
            {
                plan: async () => {
                    calls.push(calls.length);

                    if (calls.length === 1) {
                        for (let index = 0; index < 4; index += 1) {
                            // eslint-disable-next-line no-await-in-loop -- the updates arrive one after another
                            await target.closeUnapproved({ agents: [...unrelated.agents, { ...mine, envNames: [`V${String(index)}`], label: `Fake ${String(index)}` }], consents: [] });
                        }
                    }

                    return { args: [], command: "neore-no-such-agent", cwd, env: { PATH: "/nonexistent" }, firstParty: false, gatewayRoute: false, scratch: false, secretNames: [] };
                },
            },
        );

        // The agent is known before the slow plan starts.
        await target.closeUnapproved({ agents: [...unrelated.agents, mine], consents: [] });
        await expect(target.startSession("fake", "Fake", scratch.work)).rejects.toThrow(MISSING_COMMAND);
        expect(calls).toHaveLength(1);
    });

    it("still sees a start in flight after another start of the same agent has finished", async () => {
        const bad = { args: [], command: "neore-no-such-agent", cwd: scratch.dir, env: { PATH: "/nonexistent" }, firstParty: false, gatewayRoute: false, scratch: false, secretNames: [] };
        let released = false;
        let calls = 0;
        const target = make(
            {},
            {
                plan: async () => {
                    calls += 1;

                    // The first start answers at once; the second waits.
                    if (calls === 2) {
                        await vi.waitFor(() => expect(released).toBe(true));
                    }

                    return bad;
                },
            },
        );

        const first = messageOf(target.startSession("fake", "Fake", scratch.work));
        const second = messageOf(target.startSession("fake", "Fake", scratch.work));

        await first;
        // The agent is removed while the second start still waits for its plan.
        await target.closeUnapproved({ agents: [], consents: [] });
        released = true;

        // Its plan is made again (a third call) rather than used as it came.
        await second;
        expect(calls).toBeGreaterThanOrEqual(3);
    });

    it("makes a plan again when the agent's variables were edited while it was made", async () => {
        const bad = { args: [], command: "neore-no-such-agent", cwd: scratch.dir, env: { PATH: "/nonexistent" }, firstParty: false, gatewayRoute: false, scratch: false, secretNames: [] };
        let calls = 0;
        const target = make(
            {},
            {
                plan: async () => {
                    calls += 1;

                    if (calls === 1) {
                        // A value is replaced (or removed) while the first plan is being made.
                        target.environmentChanged("fake");
                    }

                    return bad;
                },
            },
        );

        await expect(target.startSession("fake", "Fake", scratch.work)).rejects.toThrow(MISSING_COMMAND);
        expect(calls).toBe(2);
    });

    it("leaves a plan of another agent alone when only this agent's variables changed", async () => {
        const bad = { args: [], command: "neore-no-such-agent", cwd: scratch.dir, env: { PATH: "/nonexistent" }, firstParty: false, gatewayRoute: false, scratch: false, secretNames: [] };
        let calls = 0;
        const target = make(
            {},
            {
                plan: async () => {
                    calls += 1;
                    target.environmentChanged("someone-else");

                    return bad;
                },
            },
        );

        await expect(target.startSession("fake", "Fake", scratch.work)).rejects.toThrow(MISSING_COMMAND);
        expect(calls).toBe(1);
    });
});

describe("port previews", () => {
    const withWindow = (openPreviewWindow?: ConstructorParameters<typeof AcpManager>[0]["openPreviewWindow"]): AcpManager =>
        new AcpManager({
            appVersion: "9.9.9",
            onChange: () => {},
            plan: (_key, folder) => scratch.plan({}, folder),
            spawn: spawnAgent,
            startupTimeoutMs: 8000,
            ...(openPreviewWindow !== undefined && { openPreviewWindow }),
        });
    const REQUEST = { name: "node", pid: 4242, port: 5173, startedAt: "Mon Nov 3 10:00:00 2026" };

    // Reads the real process table and sockets, like the ports tests.
    it.skipIf(!portsSupported || firstExisting(["/bin/ps", "/usr/bin/ps"]) === undefined)("refuses a server that is not below this session's agent, and opens no window for it", async () => {
        const open = vi.fn();
        const target = withWindow(open);
        const id = await start(target);

        expect(await target.openPreview(id, REQUEST)).toEqual({ opened: false, reason: "that server is no longer listening in this session" });
        expect(open).not.toHaveBeenCalled();
        target.killAll();
    });

    it("has no preview where no window opener was given, and refuses a session that no longer exists", async () => {
        const target = withWindow();
        const id = await start(target);

        expect(await target.openPreview(id, REQUEST)).toEqual({ opened: false, reason: "previews are not available here" });
        await expect(target.openPreview("missing", REQUEST)).rejects.toThrow("no longer exists");
        target.killAll();
    });
});

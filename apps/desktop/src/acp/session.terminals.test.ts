/**
 * A coding agent's terminals: offered only to a session whose folder is on this computer, each create asked about
 * once (never "always", only in this window), run by the core, read back by the id this session minted, and killed on
 * cancel and released when the session ends. A tool call that shows a terminal reports its output and exit once it ended.
 */
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { ToolReport } from "./host-events";
import type { HostSessionInfo, SessionObserver } from "./ingest";
import type { PermissionGate, PermissionRequest } from "./permission";
import { AgentSession } from "./session";
import type { TerminalExitStatus, TerminalHost } from "./terminals";
import type { MemoryAgent } from "./testing/harness";
import { memoryAgent } from "./testing/harness";

const HOST_INFO: HostSessionInfo = { agentKey: "example", agentLabel: "Example", folderId: "f1", folderLabel: "neore" };

const fakeHost = () => {
    let finish: (exit: TerminalExitStatus) => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
    const exited = new Promise<TerminalExitStatus>((resolve) => {
        finish = resolve;
    });
    const host = {
        available: vi.fn(() => true),
        kill: vi.fn(),
        output: vi.fn(() => {
            return { exitStatus: null, output: "building...\nok", truncated: false };
        }),
        pid: vi.fn((): number | undefined => 9001),
        release: vi.fn(),
        start: vi.fn(async () => 41),
        wait: vi.fn(async () => await exited),
    } satisfies TerminalHost;

    return { finish, host };
};

const allow = (asked: PermissionRequest[]): PermissionGate => {
    return {
        ask: async (request) => {
            asked.push(request);

            return { optionId: "allow", outcome: "selected" };
        },
        cancelRequest: () => false,
        cancelSession: () => {},
    };
};

/** The frame the host wrote for `method`, once it has. */
const frameFor = async (agent: MemoryAgent, method: string): Promise<Record<string, unknown>> => {
    await expect.poll(() => agent.written.some((frame) => frame.method === method)).toBe(true);

    return agent.written.find((frame) => frame.method === method) ?? {};
};

/** The host's answer to the agent's request `id`, once it has. */
const answerTo = async (agent: MemoryAgent, id: number): Promise<Record<string, unknown>> => {
    await expect.poll(() => agent.written.some((frame) => frame.id === id && !("method" in frame))).toBe(true);

    return agent.written.find((frame) => frame.id === id && !("method" in frame)) ?? {};
};

const open = async (options: {
    cancelGraceMs?: number;
    folderIsRemote?: boolean;
    gate: PermissionGate;
    host: TerminalHost;
    observer?: SessionObserver;
    pid?: number;
}) => {
    const agent = memoryAgent();
    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        folder: "/work",
        gate: options.gate,
        onChange: () => {},
        process: { ...agent.process, pid: options.pid },
        terminals: options.host,
        ...options.cancelGraceMs !== undefined && { cancelGraceMs: options.cancelGraceMs },
        ...options.folderIsRemote === true && { folderIsRemote: true },
        ...options.observer !== undefined && { hostInfo: HOST_INFO, observer: options.observer },
    });
    const started = session.start();
    const initialize = await frameFor(agent, "initialize");

    agent.say({ id: initialize.id, result: { agentCapabilities: {}, protocolVersion: 1 } });

    const opened = await frameFor(agent, "session/new");

    agent.say({ id: opened.id, result: { sessionId: "sess_1" } });
    await started;

    return { agent, initialize, session };
};

/** Starts a turn, so a request has something to authorize. */
const busy = async (agent: MemoryAgent, session: AgentSession): Promise<Record<string, unknown>> => {
    session.send("build it");

    return await frameFor(agent, "session/prompt");
};

const create = (agent: MemoryAgent, id: number, params: Record<string, unknown> = {}): void => {
    agent.say({ id, method: "terminal/create", params: { args: ["--watch", "it's"], command: "npm test", sessionId: "sess_1", ...params } });
};

describe("a command an agent wants to run between two prompts", () => {
    it.each([["before", true], ["after", false]])("is ended by a Stop of the prompt's turn that took it over while it ran, when its call showed it %s", async (_when, isShownBefore) => {
        const { host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host });
        const prompt = await busy(agent, session);

        agent.say({ id: prompt.id, result: { stopReason: "end_turn" } });
        await expect.poll(() => session.snapshot().status).toBe("idle");
        create(agent, 20);

        const { result } = await answerTo(agent, 20);
        const { terminalId } = result as { terminalId: string };

        const report = (update: Record<string, unknown>): void => agent.say({ method: "session/update", params: { sessionId: "sess_1", update } });
        const shown = { content: [{ terminalId, type: "terminal" }] };

        report({ sessionUpdate: "tool_call", status: "in_progress", title: "Test", toolCallId: "t1", ...isShownBefore && shown });
        await expect.poll(() => session.snapshot().turns.at(-1)?.tools).toHaveLength(1);

        session.send("and the docs?");
        await expect.poll(() => session.snapshot().turns.at(-1)).toMatchObject({ tools: [{ id: "t1" }], user: "and the docs?" });
        report({ sessionUpdate: "tool_call_update", title: "Tests", toolCallId: "t1", ...!isShownBefore && shown });
        await expect.poll(() => session.snapshot().turns.at(-1)?.tools[0]?.title).toBe("Tests");
        expect(host.kill).not.toHaveBeenCalled();
        session.cancel();
        expect(host.kill).toHaveBeenCalledTimes(1);
        await session.close();
    });

    it("is asked again in the turn of a prompt that comes meanwhile, and runs once it is allowed there", async () => {
        const { host } = fakeHost();
        const answers: (() => void)[] = [];
        const cancels: (() => void)[] = [];
        const gate: PermissionGate = {
            ask: async () =>
                await new Promise((resolve) => {
                    answers.push(() => resolve({ optionId: "allow", outcome: "selected" }));
                    cancels.push(() => resolve({ outcome: "cancelled" }));
                }),
            cancelRequest: () => false,
            cancelSession: () => {
                for (const cancel of cancels) {
                    cancel();
                }
            },
        };
        const { agent, session } = await open({ gate, host });
        const prompt = await busy(agent, session);

        agent.say({ id: prompt.id, result: { stopReason: "end_turn" } });
        await expect.poll(() => session.snapshot().status).toBe("idle");
        create(agent, 20);
        await expect.poll(() => answers.length).toBe(1);
        expect(session.snapshot().turns.at(-1)).toMatchObject({ own: true });

        session.send("and the docs?");
        await expect.poll(() => answers.length).toBe(2);
        expect(host.start).not.toHaveBeenCalled();
        answers[1]?.();

        await expect(answerTo(agent, 20)).resolves.toMatchObject({ result: { terminalId: expect.any(String) } });
        expect(host.start).toHaveBeenCalledTimes(1);

        // It belongs to the prompt's turn: a Stop of that turn ends it.
        session.cancel();
        expect(host.kill).toHaveBeenCalledTimes(1);
        await session.close();
    });
});

describe("a session's terminals", () => {
    it("are offered only by a session whose folder is on this computer", async () => {
        const local = await open({ gate: allow([]), host: fakeHost().host });
        const server = await open({ folderIsRemote: true, gate: allow([]), host: fakeHost().host });

        expect(local.initialize).toMatchObject({ params: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true } } });
        expect(server.initialize).toMatchObject({ params: { clientCapabilities: { terminal: false } } });

        await busy(server.agent, server.session);
        create(server.agent, 5);
        expect(await answerTo(server.agent, 5)).toMatchObject({ error: { code: -32_601 } });
    });

    it("count as running for a move only while the command runs, not once it exited without being released", async () => {
        const { finish, host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host });

        expect(session.terminalCount()).toBe(0);
        await busy(agent, session);
        create(agent, 5);
        await answerTo(agent, 5);
        expect(session.terminalCount()).toBe(1);

        finish({ exitCode: 0, signal: null });
        await expect.poll(() => session.terminalCount()).toBe(0);
    });

    it("are roots of the session's process trees while their command runs, and are counted once it has ended", async () => {
        const { finish, host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host, pid: 100 });

        expect(session.processTrees()).toStrictEqual({ commandsEnded: 0, pids: [100] });
        expect(session.runningTurnId).toBeUndefined();
        await busy(agent, session);
        expect(session.runningTurnId).toStrictEqual(expect.any(String));
        create(agent, 5);
        await answerTo(agent, 5);
        expect(session.processTrees()).toStrictEqual({ commandsEnded: 0, pids: [100, 9001] });

        finish({ exitCode: 0, signal: null });
        await expect.poll(() => session.processTrees()).toStrictEqual({ commandsEnded: 1, pids: [100] });
    });

    it("are not offered where the computer could not start one", async () => {
        const unavailable = await open({ gate: allow([]), host: { ...fakeHost().host, available: () => false } });

        expect(unavailable.initialize).toMatchObject({ params: { clientCapabilities: { terminal: false } } });
    });

    it("asks once, in this window only, with the exact line and only allow-once or decline, then runs it through the core", async () => {
        const asked: PermissionRequest[] = [];
        const { finish, host } = fakeHost();
        const { agent, session } = await open({ gate: allow(asked), host });

        await busy(agent, session);
        create(agent, 5, { cwd: "/work/app", env: [{ name: "CI", value: "1" }], outputByteLimit: 1000 });

        const created = await answerTo(agent, 5);

        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({
            localOnly: true,
            params: {
                options: [
                    { kind: "allow_once", optionId: "allow" },
                    { kind: "reject_once", optionId: "decline" },
                ],
                toolCall: { kind: "execute", rawInput: { command: String.raw`env CI=1 sh -c 'npm test --watch '\''it'\''\'\'''\''s'\'''`, cwd: "/work/app" } },
            },
        });
        expect(host.start).toHaveBeenCalledWith({
            agentKey: "example",
            cwd: "/work/app",
            env: [["CI", "1"]],
            folder: "/work",
            line: String.raw`npm test --watch 'it'\''s'`,
            outputByteLimit: 1000,
        });

        const { terminalId } = created.result as { terminalId: string };

        expect(terminalId.startsWith("term_")).toBe(true);

        agent.say({ id: 6, method: "terminal/output", params: { sessionId: "sess_1", terminalId } });
        expect(await answerTo(agent, 6)).toMatchObject({ result: { output: "building...\nok", truncated: false } });

        agent.say({ id: 7, method: "terminal/kill", params: { sessionId: "sess_1", terminalId } });
        await answerTo(agent, 7);
        expect(host.kill).toHaveBeenCalledWith(41);

        // An id this session did not mint names nothing, whoever's it is.
        agent.say({ id: 8, method: "terminal/output", params: { sessionId: "sess_1", terminalId: "41" } });
        expect(await answerTo(agent, 8)).toMatchObject({ error: { code: -32_602 } });

        agent.say({ id: 9, method: "terminal/release", params: { sessionId: "sess_1", terminalId } });
        await answerTo(agent, 9);

        // The released command exits, and only then is its core handle freed (after its output was read).
        finish({ exitCode: null, signal: "SIGKILL" });
        await expect.poll(() => host.release.mock.calls.length).toBe(1);
        expect(host.release).toHaveBeenCalledWith(41);
    });

    it("starts nothing when the person declines, or outside a running turn", async () => {
        const { host } = fakeHost();
        const decline: PermissionGate = {
            ask: async () => {
                return { optionId: "decline", outcome: "selected" };
            },
            cancelRequest: () => false,
            cancelSession: () => {},
        };
        const { agent, session } = await open({ gate: decline, host });

        create(agent, 4);
        expect(await answerTo(agent, 4)).toMatchObject({ error: {} });

        await busy(agent, session);
        create(agent, 5);
        expect(await answerTo(agent, 5)).toMatchObject({ error: { message: "the command was not allowed" } });
        expect(host.start).not.toHaveBeenCalled();
    });

    it("reports a tool call's terminal output and exit once the terminal ended", async () => {
        const tools: unknown[] = [];
        const observer: SessionObserver = {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: (_session, _turn, tool) => {
                tools.push(tool);
            },
            turnEnded: () => {},
            turnStarted: () => {},
        };
        const { finish, host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host, observer });

        await busy(agent, session);
        create(agent, 5);

        const answer = await answerTo(agent, 5);
        const { terminalId } = answer.result as { terminalId: string };

        agent.say({
            method: "session/update",
            params: { sessionId: "sess_1", update: { content: [{ terminalId, type: "terminal" }], kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "npm test", toolCallId: "call_1" } },
        });
        await expect.poll(() => tools.length).toBe(1);
        expect(tools[0]).not.toHaveProperty("output");

        finish({ exitCode: 0, signal: null });
        await expect.poll(() => tools.length).toBe(2);
        expect(tools[1]).toMatchObject({ exit: { code: 0 }, id: "call_1", output: "building...\nok" });

        agent.say({ id: 6, method: "terminal/wait_for_exit", params: { sessionId: "sess_1", terminalId } });
        expect(await answerTo(agent, 6)).toMatchObject({ result: { exitCode: 0, signal: null } });
    });

    // The line the shell ran for `create`: its last argument is quoted.
    const LINE = String.raw`npm test --watch 'it'\''s'`;

    it.each([
        ["the line itself", LINE, {}, true],
        ["the line in backticks", `\`${LINE}\``, {}, true],
        ["less than the line", "npm test", {}, false],
        ["the line, run with a variable the title does not show", LINE, { env: [{ name: "PYTEST_ADDOPTS", value: "--co" }] }, false],
    ] as const)("says whether a call's title is what its terminal ran: %s", async (_name, title, params, isTitle) => {
        const tools: ToolReport[] = [];
        const observer: SessionObserver = {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: (_session, _turn, tool) => {
                tools.push(tool);
            },
            turnEnded: () => {},
            turnStarted: () => {},
        };
        const { finish, host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host, observer });

        await busy(agent, session);
        create(agent, 5, params);

        const { result } = await answerTo(agent, 5);
        const { terminalId } = result as { terminalId: string };

        agent.say({
            method: "session/update",
            params: { sessionId: "sess_1", update: { content: [{ terminalId, type: "terminal" }], kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title, toolCallId: "call_1" } },
        });
        await expect.poll(() => tools.length).toBe(1);
        finish({ exitCode: 0, signal: null });
        await expect.poll(() => tools.length).toBe(2);

        expect(tools[1]).toMatchObject({ exit: { code: 0 }, exitOfTitle: isTitle });
    });

    it("reports a running terminal's output to its tool row when the agent reads it", async () => {
        const tools: unknown[] = [];
        const observer: SessionObserver = {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: (_session, _turn, tool) => {
                tools.push(tool);
            },
            turnEnded: () => {},
            turnStarted: () => {},
        };
        const { host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host, observer });

        await busy(agent, session);
        create(agent, 5);

        const created = await answerTo(agent, 5);
        const { terminalId } = created.result as { terminalId: string };

        agent.say({
            method: "session/update",
            params: { sessionId: "sess_1", update: { content: [{ terminalId, type: "terminal" }], kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "npm test", toolCallId: "call_1" } },
        });
        await expect.poll(() => tools.length).toBe(1);

        agent.say({ id: 6, method: "terminal/output", params: { sessionId: "sess_1", terminalId } });
        await answerTo(agent, 6);
        await expect.poll(() => tools.length).toBe(2);
        expect(tools[1]).toMatchObject({ id: "call_1", output: "building...\nok" });
        expect(tools[1]).not.toHaveProperty("exit");

        agent.say({ id: 7, method: "terminal/output", params: { sessionId: "sess_1", terminalId } });
        await answerTo(agent, 7);
        expect(tools).toHaveLength(2);
    });

    it("ends a command that finishes starting after its turn was cancelled and a queued turn began", async () => {
        let startedWith: (id: number) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
        const starting = new Promise<number>((resolve) => {
            startedWith = resolve;
        });
        const host = {
            available: vi.fn(() => true),
            kill: vi.fn(),
            output: vi.fn(() => {
                return { exitStatus: null, output: "", truncated: false };
            }),
            pid: vi.fn(() => undefined),
            release: vi.fn(),
            start: vi.fn(async () => await starting),
            wait: vi.fn(async () => await new Promise<TerminalExitStatus>(() => {})),
        } satisfies TerminalHost;
        const { agent, session } = await open({ gate: allow([]), host });

        const first = await busy(agent, session);

        create(agent, 5);
        await expect.poll(() => host.start.mock.calls.length).toBe(1);

        // The asking turn is cancelled and ends; the queued turn starts and resets the session's cancel flag.
        session.cancel();
        agent.say({ id: first.id, result: { stopReason: "cancelled" } });
        session.send("second");
        await expect.poll(() => agent.written.filter((frame) => frame.method === "session/prompt").length).toBe(2);

        startedWith(41);

        expect(await answerTo(agent, 5)).toMatchObject({ error: {} });
        expect(host.kill).toHaveBeenCalledWith(41);
    });

    /** A gate that holds its answer, as the core does until the person decides. */
    const heldGate = () => {
        const waiting = new Map<string, (allowed: boolean) => void>();
        const gate: PermissionGate = {
            ask: async (request) =>
                await new Promise((resolve) => {
                    waiting.set(request.requestId ?? "", (allowed) => resolve(allowed ? { optionId: "allow", outcome: "selected" } : { outcome: "cancelled" }));
                }),
            cancelRequest: vi.fn((_sessionId: string, requestId: string) => {
                waiting.get(requestId)?.(false);

                return waiting.delete(requestId);
            }),
            cancelSession: () => {},
        };

        return { gate, waiting };
    };

    it("cannot be allowed any more once the agent withdrew the request, and the host hears that it ended", async () => {
        const resolved: string[] = [];
        const observer: Partial<SessionObserver> = {
            permissionRequested: () => {},
            permissionResolved: (_session, _turn, _request, outcome) => {
                resolved.push(outcome);
            },
            turnStarted: () => {},
        };
        const { gate, waiting } = heldGate();
        const { host } = fakeHost();
        const { agent, session } = await open({ gate, host, observer: observer as SessionObserver });

        await busy(agent, session);
        create(agent, 5);
        create(agent, 6);
        await expect.poll(() => waiting.size).toBe(2);
        agent.say({ method: "$/cancel_request", params: { requestId: 5 } });

        expect(await answerTo(agent, 5)).toMatchObject({ error: { code: -32_800 } });
        // Only the one it named.
        expect(waiting.size).toBe(1);
        expect(resolved).toEqual(["cancelled"]);
        expect(host.start).not.toHaveBeenCalled();
    });

    it("starts nothing when the person's yes and the agent's withdrawal cross", async () => {
        const { gate, waiting } = heldGate();
        const { host } = fakeHost();
        const { agent, session } = await open({ gate, host });

        await busy(agent, session);
        create(agent, 5);
        await expect.poll(() => waiting.size).toBe(1);

        // The yes is given and not read yet when the withdrawal arrives.
        const [[, answer]] = [...waiting];

        answer?.(true);
        agent.say({ method: "$/cancel_request", params: { requestId: 5 } });

        expect(await answerTo(agent, 5)).toMatchObject({ error: {} });
        expect(host.start).not.toHaveBeenCalled();
    });

    it("ends a command that was starting when the agent withdrew the request", async () => {
        let startedWith: (id: number) => void = () => {};
        const { host } = fakeHost();

        host.start.mockImplementation(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
                await new Promise((resolve) => {
                    startedWith = resolve;
                }),
        );

        const { agent, session } = await open({ gate: allow([]), host });

        await busy(agent, session);
        create(agent, 5);
        await expect.poll(() => host.start.mock.calls.length).toBe(1);
        agent.say({ method: "$/cancel_request", params: { requestId: 5 } });
        startedWith(41);

        expect(await answerTo(agent, 5)).toMatchObject({ error: { code: -32_800 } });
        expect(host.kill).toHaveBeenCalledWith(41);
    });

    it("answers a withdrawn request as withdrawn when its command also fails to start", async () => {
        let refuse: (error: Error) => void = () => {};
        const { host } = fakeHost();

        host.start.mockImplementation(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
                await new Promise((_resolve, reject) => {
                    refuse = reject;
                }),
        );

        const { agent, session } = await open({ gate: allow([]), host });

        await busy(agent, session);
        create(agent, 5);
        await expect.poll(() => host.start.mock.calls.length).toBe(1);
        agent.say({ method: "$/cancel_request", params: { requestId: 5 } });
        refuse(new Error("the folder is gone"));

        expect(await answerTo(agent, 5)).toMatchObject({ error: { code: -32_800 } });
    });

    it("start nothing more once the turn hit the usage limit, while the running ones are being ended", async () => {
        const { finish, host } = fakeHost();
        let startedWith: (id: number) => void = () => {};
        const { agent, session } = await open({ gate: allow([]), host });
        const prompt = await busy(agent, session);

        create(agent, 5);
        await answerTo(agent, 5);
        host.start.mockImplementation(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
                await new Promise((resolve) => {
                    startedWith = resolve;
                }),
        );
        create(agent, 6);
        await expect.poll(() => host.start.mock.calls.length).toBe(2);

        // The first command was killed and has not reported its end yet, so the turn is still the current one.
        agent.say({ error: { code: -32_003, message: "Quota exceeded" }, id: prompt.id });
        await expect.poll(() => host.kill.mock.calls.length).toBe(1);
        startedWith(42);

        expect(await answerTo(agent, 6)).toMatchObject({ error: { message: "the turn ended before the command started" } });
        expect(host.kill).toHaveBeenCalledWith(42);
        finish({ exitCode: null, signal: "SIGKILL" });
        await expect.poll(() => session.snapshot().status).toBe("idle");
    });

    it("are killed when the turn is cancelled and released when the session ends", async () => {
        const { host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host });

        await busy(agent, session);
        create(agent, 5);
        await answerTo(agent, 5);

        session.cancel();
        expect(host.kill).toHaveBeenCalledWith(41);

        await session.close();
        expect(host.release).toHaveBeenCalledWith(41);
    });

    it("tells the web a command run here is whole, with its line and folder, and offers it allow once and decline", async () => {
        const requested: unknown[] = [];
        const observer: SessionObserver = {
            permissionRequested: (_session, _turn, request) => {
                requested.push(request);
            },
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded: () => {},
            turnStarted: () => {},
        };
        const { host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host, observer });

        await busy(agent, session);
        create(agent, 5);
        await answerTo(agent, 5);

        expect(requested).toEqual([
            expect.objectContaining({
                command: expect.stringContaining("npm test") as unknown,
                complete: true,
                folder: "neore",
                options: [expect.objectContaining({ kind: "allow_once", optionId: "allow" }), expect.objectContaining({ kind: "reject_once", optionId: "decline" })],
            }),
        ]);
    });

    it("tells the web a request whose details were cut is incomplete", async () => {
        const requested: unknown[] = [];
        const observer: SessionObserver = {
            permissionRequested: (_session, _turn, request) => {
                requested.push(request);
            },
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded: () => {},
            turnStarted: () => {},
        };
        const { host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host, observer });

        await busy(agent, session);

        // Details past the most the core keeps: the request is cut, so it is not whole.
        agent.say({
            id: 9,
            method: "session/request_permission",
            params: {
                options: [
                    { kind: "allow_once", name: "Allow", optionId: "allow" },
                    { kind: "reject_once", name: "Deny", optionId: "deny" },
                ],
                sessionId: "sess_1",
                toolCall: { kind: "execute", rawInput: { command: "x".repeat(70_000) }, title: "Run", toolCallId: "call_9" },
            },
        });
        await expect.poll(() => requested.length).toBe(1);
        expect(requested[0]).toMatchObject({ complete: false });
    });

    it("keeps a cancelled command's final output readable until the agent releases it", async () => {
        const { finish, host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host });
        const first = await busy(agent, session);

        create(agent, 5);

        const created = await answerTo(agent, 5);
        const { terminalId } = created.result as { terminalId: string };

        session.cancel();
        agent.say({ id: first.id, result: { stopReason: "cancelled" } });
        finish({ exitCode: null, signal: "SIGKILL" });

        // The command's core handle is freed once it has ended and its output is read, not when the agent releases it.
        await expect.poll(() => host.release.mock.calls.length).toBe(1);

        agent.say({ id: 6, method: "terminal/wait_for_exit", params: { sessionId: "sess_1", terminalId } });
        expect(await answerTo(agent, 6)).toMatchObject({ result: { exitCode: null, signal: "SIGKILL" } });

        agent.say({ id: 7, method: "terminal/output", params: { sessionId: "sess_1", terminalId } });
        expect(await answerTo(agent, 7)).toMatchObject({ result: { output: "building...\nok" } });

        agent.say({ id: 8, method: "terminal/release", params: { sessionId: "sess_1", terminalId } });
        expect(await answerTo(agent, 8)).not.toHaveProperty("error");
    });

    it("does not end an agent that answered the cancel in time, while a killed command's result is still due", async () => {
        const events: { kind: string; reason?: string }[] = [];
        const observer: SessionObserver = {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {
                events.push({ kind: "sessionEnded" });
            },
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded: (_session, _turn, reason) => {
                events.push({ kind: "turnEnded", reason });
            },
            turnStarted: () => {},
        };

        // The grace period is the session's own timer: the fake clock runs it out, with no real wait.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const { finish, host } = fakeHost();
        const { agent, session } = await open({ cancelGraceMs: 400, gate: allow([]), host, observer });
        const first = await busy(agent, session);

        create(agent, 5);
        await answerTo(agent, 5);

        session.cancel();
        // The agent stops right away. The grace period runs on, while the killed command's exit is still to come.
        agent.say({ id: first.id, result: { stopReason: "cancelled" } });
        await vi.advanceTimersByTimeAsync(1000);
        finish({ exitCode: null, signal: "SIGKILL" });

        await expect.poll(() => events.some((event) => event.kind === "turnEnded")).toBe(true);
        expect(events).toEqual([{ kind: "turnEnded", reason: "cancelled" }]);
    });

    it("reports a cancelled command's exit before the cancelled turn ends", async () => {
        const events: { kind: string; tool?: ToolReport }[] = [];
        const observer: SessionObserver = {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: (_session, _turn, tool) => {
                events.push({ kind: "tool", tool });
            },
            turnEnded: () => {
                events.push({ kind: "turnEnded" });
            },
            turnStarted: () => {},
        };
        const { finish, host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host, observer });

        const first = await busy(agent, session);

        create(agent, 5);

        const answer = await answerTo(agent, 5);
        const { terminalId } = answer.result as { terminalId: string };

        agent.say({
            method: "session/update",
            params: { sessionId: "sess_1", update: { content: [{ terminalId, type: "terminal" }], kind: "execute", sessionUpdate: "tool_call", status: "in_progress", title: "npm test", toolCallId: "call_1" } },
        });
        await expect.poll(() => events.length).toBe(1);

        session.cancel();
        // The agent answers the cancelled prompt, and the command the cancel killed reports how it ended right after.
        agent.say({ id: first.id, result: { stopReason: "cancelled" } });
        finish({ exitCode: null, signal: "SIGKILL" });

        await expect.poll(() => events.some((event) => event.kind === "turnEnded")).toBe(true);
        await expect.poll(() => events.some((event) => event.kind === "tool" && event.tool?.exit !== undefined)).toBe(true);

        const turnEnd = events.findIndex((event) => event.kind === "turnEnded");
        const exitReport = events.findIndex((event) => event.kind === "tool" && event.tool?.exit !== undefined);

        expect(exitReport).toBeGreaterThan(-1);
        expect(exitReport).toBeLessThan(turnEnd);
        expect(events[exitReport]?.tool).toMatchObject({ id: "call_1", output: "building...\nok" });
    });

    it.each([["the usage limit", -32_003], ["an error", -32_603]])("leave a turn's length at the agent's answer when %s ends it while they are still ending", async (_how, code) => {
        vi.useFakeTimers({ toFake: ["Date", "performance"] });
        onTestFinished(() => {
            vi.useRealTimers();
        });

        const lengths: (number | undefined)[] = [];
        const observer: SessionObserver = {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded: (_session, _turn, _reason, _error, details) => {
                lengths.push(details?.durationMs);
            },
            turnStarted: () => {},
        };
        const { finish, host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host, observer });
        const prompt = await busy(agent, session);

        create(agent, 5);
        await answerTo(agent, 5);
        vi.advanceTimersByTime(3000);
        agent.say({ error: { code, message: "no more" }, id: prompt.id });
        await expect.poll(() => host.kill.mock.calls.length).toBe(1);
        vi.advanceTimersByTime(1500);
        finish({ exitCode: null, signal: "SIGKILL" });

        await expect.poll(() => lengths).toHaveLength(1);
        // Without the 1.5 s the command took to end; a poll may move the faked clock by a few steps of its own.
        expect(lengths[0]).toBeGreaterThanOrEqual(3000);
        expect(lengths[0]).toBeLessThan(4000);
        await session.close();
    });

    it("are killed when the account's usage limit ends the turn", async () => {
        const { finish, host } = fakeHost();
        const { agent, session } = await open({ gate: allow([]), host });
        const prompt = await busy(agent, session);

        create(agent, 5);
        await answerTo(agent, 5);
        agent.say({ error: { code: -32_003, message: "Quota exceeded" }, id: prompt.id });

        await expect.poll(() => host.kill.mock.calls).toEqual([[41]]);
        finish({ exitCode: null, signal: "SIGKILL" });
        await expect.poll(() => session.snapshot().status).toBe("idle");
    });
});

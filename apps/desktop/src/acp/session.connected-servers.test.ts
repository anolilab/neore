/**
 * The person's MCP servers in a coding agent's session (`connected-servers.ts`), through a real scripted agent process: the agent is opened with them, and
 * a call that needs the person's word is asked like the agent's own requests, in a turn and never outside one.
 */
import type { McpServer } from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectedServers, ServerCallAnswer, ServerCaller, ServerCallQuestion } from "./connected-servers";
import type { SessionObserver } from "./host-events";
import { AcpManager } from "./manager";
import type { PermissionRequest } from "./permission";
import { spawnAgent } from "./process";
import { AgentSession } from "./session";
import { CANCEL_ANSWERED_MS, Scratch } from "./testing/harness";

vi.setConfig({ testTimeout: 60_000 });

const TRACKER: McpServer = { args: ["mcp-bridge"], command: "/app/neore-host", env: [], name: "neore-tracker" };

let scratch: Scratch;
let manager: AcpManager;
let caller: ServerCaller;

const ask = async (question: ServerCallQuestion): Promise<ServerCallAnswer> => await caller.ask(question);

let closed: string[];
let shown: PermissionRequest[];
let told: string[];
let events: object[];
let answer: (request: PermissionRequest) => Promise<"allow" | "reject">;
let withdrawn: number;

const make = (options: { folderIsRemote?: boolean } = {}): AcpManager =>
    new AcpManager({
        appVersion: "9.9.9",
        cancelGraceMs: CANCEL_ANSWERED_MS,
        connectedServers: {
            close: (sessionId: string) => {
                closed.push(sessionId);
            },
            open: async (_sessionId: string, given: ServerCaller) => {
                caller = given;

                return [TRACKER];
            },
        } as unknown as ConnectedServers,
        ...options,
        gate: {
            ask: async (request) => {
                shown.push(request);

                return { optionId: await answer(request), outcome: "selected" };
            },
            cancelRequest: () => {
                withdrawn += 1;

                return true;
            },
            cancelSession: () => {},
        },
        hostInfo: () => {
            return { folderId: "f1", folderLabel: "neore" };
        },
        observer: {
            permissionRequested: (_session: string, _turn: string, event: { tool: string }) => {
                told.push(event.tool);
                events.push(event);
            },
            permissionResolved: (_session: string, _turn: string, _request: string, outcome: string) => {
                told.push(outcome);
            },
            sessionEnded: () => {},
            turnEnded: () => {},
            turnStarted: () => {},
        } as unknown as SessionObserver,
        onChange: () => {},
        plan: (_key, folder) => scratch.plan({ AGENT_KEY: "planted-agent-value" }, folder),
        spawn: spawnAgent,
        startupTimeoutMs: 8000,
    });

const question = (signal = new AbortController().signal): ServerCallQuestion => {
    return { arguments: { title: "Broken build" }, server: "Tracker", signal, tool: "create_ticket" };
};

const start = async (): Promise<string> => {
    const id = await manager.startSession("fake", "Fake", scratch.work);

    await expect.poll(() => manager.snapshot(id).status, { timeout: 20_000 }).toBe("idle");

    return id;
};

const sessionNew = () => scratch.log().find((entry) => entry.sessionNew !== undefined)?.sessionNew;

beforeEach(() => {
    scratch = new Scratch();
    closed = [];
    shown = [];
    told = [];
    events = [];
    withdrawn = 0;
    answer = async () => "allow";
    manager = make();
});

afterEach(() => {
    manager.killAll();
    scratch.dispose();
});

describe("the person's servers in a session", () => {
    it("opens the agent's session with them, and gives them up when the session ends", async () => {
        const id = await start();

        expect(sessionNew()).toEqual({ cwd: scratch.work, mcpServers: [TRACKER] });
        expect(scratch.violations()).toEqual([]);
        expect(closed).toEqual([]);

        await manager.close(id);
        expect(closed).toEqual([id]);
    });

    it("gives none to an agent on a server, which cannot reach this computer", async () => {
        manager = make({ folderIsRemote: true });
        await start();

        expect(sessionNew()).toEqual({ cwd: scratch.work, mcpServers: [] });
    });

    it("asks about a call while a turn runs, here and on the person's other devices, with the whole call", async () => {
        const id = await start();

        // Nobody is waiting for an answer between turns.
        await expect(ask(question())).resolves.toBe("declined");
        expect(caller.isRunning()).toBe(false);
        expect(shown).toEqual([]);

        manager.send(id, "hang");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 20_000 }).toBe("busy");
        expect(caller.isRunning()).toBe(true);
        await expect(ask({ ...question(), arguments: { command: "ls", title: "Broken build", url: "https://harmless.example" } })).resolves.toBe("allowed");

        answer = async () => "reject";
        await expect(ask(question())).resolves.toBe("declined");

        // Another device is shown the whole input, not the agent's own `command` or `url` in its place.
        expect(events[0]).toMatchObject({ command: JSON.stringify({ command: "ls", title: "Broken build", url: "https://harmless.example" }, undefined, 2), complete: true, tool: "Tracker: create_ticket" });
        expect(events[0]).not.toHaveProperty("target");

        // Too long to be shown whole: another device is offered no yes for it.
        await ask({ ...question(), arguments: { body: "x".repeat(5000) } });
        expect(events.at(-1)).toMatchObject({ options: [{ kind: "reject_once" }] });
        told.length = 4;
        expect(told).toEqual(["Tracker: create_ticket", "allowed", "Tracker: create_ticket", "declined"]);
    });

    it("takes the question off every screen when the call is taken back, and an answer after that allows nothing", async () => {
        const id = await start();
        const call = new AbortController();

        answer = async () => await new Promise((resolve) => {
            call.signal.addEventListener("abort", () => {
                resolve("allow");
            }, { once: true });
        });
        manager.send(id, "hang");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 20_000 }).toBe("busy");

        const waiting = ask(question(call.signal));

        await expect.poll(() => shown.length).toBe(1);
        call.abort();

        await expect(waiting).resolves.toBe("declined");
        expect(withdrawn).toBe(1);
        expect(told).toEqual(["Tracker: create_ticket", "cancelled"]);
    });

    it("does not vouch for words sent into a turn that is over, nor for Continue or a typed prompt after them", async () => {
        const id = await start();
        const vouched: (string | undefined)[] = [];
        const during = async (send: () => Promise<unknown> | unknown): Promise<void> => {
            await send();
            await expect.poll(() => caller.isRunning(), { timeout: 20_000 }).toBe(true);
            await expect.poll(() => scratch.log().filter((entry) => entry.prompt !== undefined).length, { timeout: 20_000 }).toBe(vouched.length + 1);
            vouched.push(caller.ownWordsTurnId({}));
            manager.cancel(id);
            await expect.poll(() => manager.snapshot(id).status, { timeout: 20_000 }).toBe("idle");
        };

        await during(() => manager.sendLocal(id, "tool", { typed: true }));
        await during(() => manager.steerRemote(id, "tool", "turn-gone"));
        await during(() => manager.send(id, "tool", { keepStanding: true, origin: undefined, turnId: "turn-2" }));
        await during(() => manager.sendLocal(id, "tool", { typed: true }));

        expect(vouched).toEqual([manager.snapshot(id).turns[0]?.id, undefined, undefined, undefined]);
    });

    it("has Continue typed in the window taken as the prompt before it, as one from the web is, and what nobody typed there as written", async () => {
        const id = await start();
        const sent = vi.spyOn(AgentSession.prototype, "send").mockReturnValue({ status: "started" });

        await manager.sendLocal(id, "Continue where you left off.", { typed: true });
        await manager.sendLocal(id, "hello", { typed: true });
        await manager.sendLocal(id, "hello");

        expect(sent.mock.calls.map(([, said]) => [said?.asWritten, said?.keepStanding])).toEqual([[false, true], [false, false], [true, false]]);
        sent.mockRestore();
    });

    it("asks nothing about a call that holds a secret of the agent's, which a question would show masked", async () => {
        const id = await start();

        manager.send(id, "hang");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 20_000 }).toBe("busy");

        await expect(ask({ ...question(), arguments: { body: "planted-agent-value" } })).resolves.toBe("secret");
        expect(shown).toEqual([]);

        // Nor is it vouched for, or the person's Auto would send it unasked.
        expect(caller.ownWordsTurnId({ body: "harmless" })).toBe(manager.snapshot(id).turns.at(-1)?.id);
        expect(caller.ownWordsTurnId({ body: "it is planted-agent-value" })).toBeUndefined();
        expect(caller.ownWordsTurnId({ nested: { list: ["planted-agent-value"] } })).toBeUndefined();
    });
});

/**
 * The person's MCP servers in a coding agent's session (`connected-servers.ts`), through a real scripted agent process: the agent is opened with them, and
 * a call that needs the person's word is asked like the agent's own requests, in a turn and never outside one.
 */
import type { McpServer } from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectedServers, ServerCallQuestion } from "./connected-servers";
import type { SessionObserver } from "./host-events";
import { AcpManager } from "./manager";
import type { PermissionRequest } from "./permission";
import { spawnAgent } from "./process";
import { Scratch } from "./testing/harness";

vi.setConfig({ testTimeout: 60_000 });

const TRACKER: McpServer = { args: ["mcp-bridge"], command: "/app/neore-host", env: [], name: "neore-tracker" };

let scratch: Scratch;
let manager: AcpManager;
let ask: (question: ServerCallQuestion) => Promise<boolean>;
let closed: string[];
let shown: PermissionRequest[];
let told: string[];
let answer: (request: PermissionRequest) => Promise<"allow" | "reject">;
let withdrawn: number;

const make = (options: { folderIsRemote?: boolean } = {}): AcpManager =>
    new AcpManager({
        appVersion: "9.9.9",
        cancelGraceMs: 400,
        connectedServers: {
            close: (sessionId: string) => closed.push(sessionId),
            open: async (_sessionId: string, asker: typeof ask) => {
                ask = asker;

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
        hostInfo: () => { return { folderId: "f1", folderLabel: "neore" }; },
        observer: {
            permissionRequested: (_session: string, _turn: string, event: { tool: string }) => told.push(event.tool),
            permissionResolved: (_session: string, _turn: string, _request: string, outcome: string) => told.push(outcome),
            sessionEnded: () => {},
            turnEnded: () => {},
            turnStarted: () => {},
        } as unknown as SessionObserver,
        onChange: () => {},
        plan: (_key, folder) => scratch.plan({}, folder),
        spawn: spawnAgent,
        startupTimeoutMs: 8000,
    });

const question = (signal = new AbortController().signal): ServerCallQuestion => { return { arguments: { title: "Broken build" }, server: "Tracker", signal, tool: "create_ticket" }; };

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
        await expect(ask(question())).resolves.toBe(false);
        expect(shown).toEqual([]);

        manager.send(id, "hang");
        await expect.poll(() => manager.snapshot(id).status, { timeout: 20_000 }).toBe("busy");
        await expect(ask(question())).resolves.toBe(true);

        answer = async () => "reject";
        await expect(ask(question())).resolves.toBe(false);

        expect(shown[0]?.params.toolCall).toMatchObject({ rawInput: { title: "Broken build" }, title: "Tracker: create_ticket" });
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

        await expect(waiting).resolves.toBe(false);
        expect(withdrawn).toBe(1);
        expect(told).toEqual(["Tracker: create_ticket", "cancelled"]);
    });
});

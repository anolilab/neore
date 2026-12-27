/**
 * A web-started session of Neore's own agent on the gateway route (plan 046, S5b, the desktop's half): the manager asks the backend for a token once
 * per start, hands it to the core in a second plan, starts without the route when the mint did not answer, and gives the token back on every way the
 * session ends. The core and the backend are stand-ins; the agent is the scripted one (`testing/fake-agent.mjs`).
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GatewayGrant, GatewayRequests, MintOutcome } from "./gateway-token";
import { GATEWAY_NOTICE, gatewayRequests, GatewayTokens } from "./gateway-token";
import type { SessionObserver } from "./host-events";
import { AcpManager } from "./manager";
import type { PermissionGate, PermissionRequest } from "./permission";
import { describePermission, offeredOptions } from "./permission";
import type { Spawner } from "./process";
import { spawnAgent } from "./process";
import { Scratch } from "./testing/harness";
import type { SpawnPlan } from "./types";

/** Obviously fake. */
const TOKEN = "gk_test_planted";
const GATEWAY = "https://gateway.test";
const REMOTE = { folderId: "folder-1", sessionId: "s1", threadId: "t1" };

let scratch: Scratch;
let managers: AcpManager[] = [];

beforeEach(() => {
    scratch = new Scratch();
    managers = [];
});

afterEach(() => {
    for (const manager of managers) {
        manager.killAll();
    }

    scratch.dispose();
    vi.restoreAllMocks();
});

interface Rig {
    gateway: GatewayTokens;
    logged: string[];
    manager: AcpManager;
    mint: ReturnType<typeof vi.fn<GatewayRequests["mint"]>>;
    plans: (GatewayGrant | undefined)[];
    revoke: ReturnType<typeof vi.fn<GatewayRequests["revoke"]>>;
    spawned: { gateway: GatewayGrant | undefined; plan: SpawnPlan }[];
    /** What the gateway state scheduled (a revoke soon after a mint of unknown outcome, a retry): run by hand. */
    timers: { ms: number; run: () => void }[];
    told: string[];
}

interface RigOptions {
    gate?: PermissionGate;
    mint?: () => Promise<MintOutcome>;
    /** A manager with no gateway at all (a build with no gateway address). */
    noGateway?: boolean;
    /** Called with the plan's number (from 1) before the plan is returned. */
    onPlan?: (number: number, gateway: GatewayGrant | undefined) => void;
    /** The real requests (`gatewayRequests`) over a stand-in backend, instead of the fakes. */
    requests?: GatewayRequests;
    /** Whether the backend answers a revoke (false: offline); default true. */
    revokeAnswers?: boolean;
    /** Whether the core says the person chose the route (`SpawnPlan.gatewayRoute`), or that answer for each plan by its number (from 1). */
    route?: boolean | ((number: number) => boolean);
    /** A server's plan: the core takes no token for it, so it never holds one in `secrets` and never refuses one. */
    serverPlan?: boolean;
    spawn?: Spawner;
    /** A file of the owed revokes. */
    stateFile?: string;
}

const rig = (options: RigOptions = {}): Rig => {
    const { gate, route = true } = options;
    const logged: string[] = [];
    const told: string[] = [];
    const plans: Rig["plans"] = [];
    const spawned: Rig["spawned"] = [];
    const granted = async (): Promise<MintOutcome> => {
        return { outcome: "token", token: TOKEN };
    };
    const mint = vi.fn<GatewayRequests["mint"]>(options.mint ?? granted);
    const revoke = vi.fn<GatewayRequests["revoke"]>(async () => options.revokeAnswers !== false);
    const timers: Rig["timers"] = [];
    const tokens = new GatewayTokens({
        requests: options.requests ?? { mint, revoke },
        schedule: (run, ms) => {
            timers.push({ ms, run });

            return () => {};
        },
        ...options.stateFile !== undefined && { stateFile: options.stateFile },
        url: GATEWAY,
    });
    const record =
        (name: string) =>
        (...parts: unknown[]) => {
            told.push(`${name} ${JSON.stringify(parts)}`);
        };
    const observer: SessionObserver = {
        permissionRequested: record("permissionRequested"),
        permissionResolved: record("permissionResolved"),
        sessionEnded: record("sessionEnded"),
        sessionOpened: record("sessionOpened"),
        text: record("text"),
        thought: record("thought"),
        tool: record("tool"),
        turnEnded: record("turnEnded"),
        turnStarted: record("turnStarted"),
    };
    const manager = new AcpManager({
        appVersion: "9.9.9",
        ...gate !== undefined && { gate },
        ...!options.noGateway && { gateway: tokens },
        hostInfo: () => {
            return { folderId: "folder-1", folderLabel: "project" };
        },
        log: (message) => {
            logged.push(message);
        },
        observer,
        onChange: () => {},
        // The core's plan: the first-party agent, the route chosen or not, and a token in `secrets` and the first line only when it was given one.
        plan: (_key, folder, gateway) => {
            plans.push(gateway);
            options.onPlan?.(plans.length, gateway);

            const secrets: Record<string, string> = gateway === undefined || options.serverPlan === true ? {} : { NEORE_GATEWAY_TOKEN: gateway.token };

            return {
                ...scratch.plan({ FAKE_AGENT_KEYS_ON_STDIN: "1" }, folder),
                firstParty: true,
                gatewayRoute: typeof route === "function" ? route(plans.length) : route,
                secretNames: [],
                secrets,
                secretsLine: `${JSON.stringify(secrets)}\n`,
            };
        },
        spawn: (plan, key, gateway) => {
            spawned.push({ gateway, plan });

            return (options.spawn ?? spawnAgent)(plan, key, ...gateway === undefined ? [] as const : [gateway] as const);
        },
        startupTimeoutMs: 8000,
    });

    managers.push(manager);

    return { gateway: tokens, logged, manager, mint, plans, revoke, spawned, timers, told };
};

/** The first line the scripted agent was handed, as it came. */
const keysLine = (): string | undefined => scratch.log().find((entry) => entry.keysLine !== undefined)?.keysLine;

const start = async (rigged: Rig, remote: Parameters<AcpManager["startSession"]>[3] = REMOTE): Promise<string> => await rigged.manager.startSession("neore", "Neore", scratch.work, remote);

describe("a web-started session on the gateway route", () => {
    it("asks once, makes a second plan with the token, and the agent gets it on its first line and in no environment", async () => {
        const rigged = rig();
        const id = await start(rigged);

        expect(rigged.mint).toHaveBeenCalledTimes(1);
        expect(rigged.mint).toHaveBeenCalledWith("s1", "folder-1");
        // The first plan is made without a token (only it can say the route was chosen); the second carries the token and the build's address.
        expect(rigged.plans).toEqual([undefined, { token: TOKEN, url: GATEWAY }]);
        expect(keysLine()).toBe(JSON.stringify({ NEORE_GATEWAY_TOKEN: TOKEN }));
        // What the spawner is handed: the plan's environment holds no token (a server's spawner takes the grant itself).
        expect(rigged.spawned).toHaveLength(1);
        expect(JSON.stringify(rigged.spawned[0]?.plan.env)).not.toContain(TOKEN);
        expect(rigged.spawned[0]?.gateway).toEqual({ token: TOKEN, url: GATEWAY });
        expect(rigged.revoke).not.toHaveBeenCalled();
        expect(rigged.manager.statusOf(id)).not.toBe("ended");
    });

    it("asks again, with a new session, for a later start: nothing is kept between starts", async () => {
        const rigged = rig();

        await start(rigged);
        await start(rigged, { ...REMOTE, sessionId: "s2", threadId: "t2" });

        expect(rigged.mint.mock.calls).toEqual([
            ["s1", "folder-1"],
            ["s2", "folder-1"],
        ]);
    });

    it("keeps one attempt per start when the plan has to be made again, and gives the same token to every plan after it", async () => {
        // The approvals of the agent change while the first plan is being made: the loop makes the plan again.
        const holder: { rigged?: Rig } = {};
        const rigged = rig({
            onPlan: (number) => {
                if (number === 1) {
                    holder.rigged?.manager.environmentChanged("neore");
                }
            },
        });

        holder.rigged = rigged;
        await start(rigged);

        expect(rigged.mint).toHaveBeenCalledTimes(1);
        expect(rigged.plans[0]).toBeUndefined();
        // The plan made again after the change carries the token already given, and nothing asks twice.
        expect(rigged.plans.slice(1).every((grant) => grant?.token === TOKEN)).toBe(true);
        expect(rigged.plans.length).toBeGreaterThanOrEqual(3);
        expect(keysLine()).toBe(JSON.stringify({ NEORE_GATEWAY_TOKEN: TOKEN }));
    });

    it("goes on without the token when the plan made again is one the core will not give it to, on a computer", async () => {
        const holder: { rigged?: Rig } = {};
        const rigged = rig({
            onPlan: (number, gateway) => {
                // The second plan carries the token and is when the approvals change; the plan made again after it is refused the token.
                if (number === 2) {
                    holder.rigged?.manager.environmentChanged("neore");
                }

                if (gateway !== undefined && number >= 3) {
                    throw new Error(`the route was unset: refused ${TOKEN}`);
                }
            },
        });

        holder.rigged = rigged;

        const id = await start(rigged);

        expect(rigged.mint).toHaveBeenCalledTimes(1);
        expect(rigged.spawned[0]?.gateway).toBeUndefined();
        expect(keysLine()).toBe("{}");
        expect(rigged.revoke).toHaveBeenCalledTimes(1);
        expect(rigged.manager.statusOf(id)).not.toBe("ended");
    });

    it("goes on without the token when the plan made again no longer chooses the route, on a server (whose plan takes no token)", async () => {
        // The person unset the route while the mint was out: the plan made with the token says so. Nothing else changes (no approvals move).
        const rigged = rig({ route: (number) => number === 1, serverPlan: true });
        const id = await start(rigged);

        expect(rigged.mint).toHaveBeenCalledTimes(1);
        expect(rigged.plans).toHaveLength(2);
        // The host is never handed a token for a start that is not on the route (it would refuse the whole start).
        expect(rigged.spawned).toHaveLength(1);
        expect(rigged.spawned[0]?.gateway).toBeUndefined();
        expect(rigged.revoke).toHaveBeenCalledTimes(1);
        expect(rigged.manager.statusOf(id)).not.toBe("ended");
    });

    it("sends the revoke owed to a start whose quit came while the request was still out", async () => {
        const holder: { rigged?: Rig } = {};
        const rigged = rig({
            mint: async () => {
                // The app quits while the mint is in the air: the revoke goes before there is a token.
                holder.rigged?.manager.killAll();

                return { outcome: "token", token: TOKEN };
            },
        });

        holder.rigged = rigged;

        const id = await start(rigged);

        // The quit sent one before there was a token; the session that went on owes its own when it ends, so the token is not left unrevoked.
        expect(rigged.revoke).toHaveBeenCalledTimes(1);
        await rigged.manager.close(id);
        await expect.poll(() => rigged.revoke.mock.calls.length, { timeout: 8000 }).toBe(2);
    });

    it.each([
        ["a prompt typed on the computer (no session the backend made)", {}, { remote: undefined }],
        ["a plan that says the route was not chosen", { route: false }, {}],
        ["a build with no gateway address", { noGateway: true }, {}],
    ] as [string, RigOptions, { remote?: Parameters<AcpManager["startSession"]>[3] }][])("asks for nothing for %s: one plan, no token, an empty first line", async (_name, options, extra) => {
        const rigged = rig(options);
        const remote = "remote" in extra ? extra.remote : REMOTE;
        const id = await rigged.manager.startSession("neore", "Neore", scratch.work, remote);

        expect(rigged.mint).not.toHaveBeenCalled();
        expect(rigged.plans).toEqual([undefined]);
        expect(keysLine()).toBe("{}");

        await rigged.manager.close(id);
        expect(rigged.revoke).not.toHaveBeenCalled();
    });
});

describe("when the mint does not answer with a token", () => {
    it("starts without the route when the mint gives no token: own keys, no second plan, no retry, and a fixed line in the session", async () => {
        const rigged = rig({
            mint: async () => {
                return { outcome: "none" };
            },
        });
        const id = await start(rigged);

        expect(rigged.mint).toHaveBeenCalledTimes(1);
        expect(rigged.plans).toEqual([undefined]);
        expect(rigged.spawned[0]?.gateway).toBeUndefined();
        expect(keysLine()).toBe("{}");
        expect(rigged.manager.statusOf(id)).not.toBe("ended");
        // No error reaches the person from the desktop and no reason from the backend: the agent prints its own neutral line, and the session says its own.
        expect(rigged.logged).toEqual([]);

        // A revoke is still owed: the backend may have recorded a row the answer never reported.
        await rigged.manager.close(id);
        expect(rigged.revoke).toHaveBeenCalledTimes(1);
        expect(rigged.revoke).toHaveBeenCalledWith("s1");
    });

    it.each([
        ["a computer", false],
        ["a server", true],
    ])("says so in the session, once, as the first words of its first reply, on %s", async (_name, serverPlan) => {
        const rigged = rig({
            mint: async () => {
                return { outcome: "unknown" };
            },
            serverPlan,
        });
        const id = await start(rigged);

        rigged.manager.send(id, "hello");
        await expect.poll(() => rigged.manager.snapshot(id).turns[0]?.stopReason, { timeout: 8000 }).toBe("end_turn");
        rigged.manager.send(id, "hello");
        await expect.poll(() => rigged.manager.snapshot(id).turns[1]?.stopReason, { timeout: 8000 }).toBe("end_turn");

        const [first, second] = rigged.manager.snapshot(id).turns;

        expect(first?.text).toBe(`${GATEWAY_NOTICE}\n\nHello world`);
        // Once: the second reply is the agent's alone.
        expect(second?.text).toBe("Hello world");
        // To the backend too, as the same text, and with nothing of the backend's reason in it.
        expect(rigged.told.filter((entry) => entry.startsWith("text ")).join("")).toContain(GATEWAY_NOTICE);
    });

    it.each([
        ["a token was given", {}],
        ["the route was not chosen", { route: false }],
    ] as [string, RigOptions][])("says nothing when %s", async (_name, options) => {
        const rigged = rig(options);
        const id = await start(rigged);

        rigged.manager.send(id, "hello");
        await expect.poll(() => rigged.manager.snapshot(id).turns[0]?.stopReason, { timeout: 8000 }).toBe("end_turn");
        expect(rigged.manager.snapshot(id).turns[0]?.text).toBe("Hello world");
    });

    it("sends a revoke soon after a mint whose answer was lost (the real request over a connection that fails after recording it), and again when the session ends", async () => {
        const recorded: { check: string; sessionId: string }[] = [];
        const requests = gatewayRequests({
            deviceId: () => "device-1",
            endpoint: new URL("https://backend.test/hosts/ingest"),
            fetch: async (_url, init) => {
                const payload = JSON.parse((JSON.parse(String(init?.body)) as { payload: string }).payload) as { check: string; sessionId: string };

                recorded.push(payload);

                // The backend recorded the mint; the connection died before the answer reached this computer.
                if (payload.check === "gateway_mint") {
                    throw new TypeError("fetch failed");
                }

                return Response.json({ revoked: 1 });
            },
            sign: () => "sig",
        });
        const rigged = rig({ requests });
        const id = await start(rigged);

        expect(recorded.map((entry) => entry.check)).toEqual(["gateway_mint"]);
        expect(rigged.timers.map((timer) => timer.ms)).toEqual([15_000]);
        expect(keysLine()).toBe("{}");

        rigged.timers[0]?.run();
        await vi.waitFor(() => expect(recorded.map((entry) => entry.check)).toEqual(["gateway_mint", "gateway_revoke"]));

        await rigged.manager.close(id);
        await vi.waitFor(() => expect(recorded.map((entry) => entry.check)).toEqual(["gateway_mint", "gateway_revoke", "gateway_revoke"]));
        expect(recorded.every((entry) => entry.sessionId === "s1")).toBe(true);
    });

    it("keeps the revoke owed in a file when the app quits before the backend answers it, and a later launch sends it", async () => {
        const stateFile = path.join(scratch.dir, "owed.json");
        const rigged = rig({ revokeAnswers: false, stateFile });

        await start(rigged);
        expect(JSON.parse(readFileSync(stateFile, "utf8"))).toEqual({ sessions: { s1: expect.any(Number) } });
        expect(readFileSync(stateFile, "utf8")).not.toContain(TOKEN);

        // The quit: the revoke goes out, is not answered (offline), and the process is gone.
        rigged.manager.killAll();
        expect(rigged.revoke).toHaveBeenCalledTimes(1);
        expect(JSON.parse(readFileSync(stateFile, "utf8"))).toEqual({ sessions: { s1: expect.any(Number) } });

        // The next launch reads the file and sends it, with the same signing, once paired.
        const next = rig({ stateFile });

        await next.gateway.ready();
        await vi.waitFor(() => expect(next.revoke).toHaveBeenCalledWith("s1"));
        await vi.waitFor(() => expect(JSON.parse(readFileSync(stateFile, "utf8"))).toEqual({ sessions: {} }));
    });
    it("starts without the route when the core will not take the token for the second plan, and gives it back", async () => {
        const rigged = rig({
            onPlan: (_number, gateway) => {
                if (gateway !== undefined) {
                    throw new Error(`the core refused ${TOKEN}`);
                }
            },
        });
        const id = await start(rigged);

        expect(rigged.mint).toHaveBeenCalledTimes(1);
        expect(rigged.spawned[0]?.gateway).toBeUndefined();
        expect(keysLine()).toBe("{}");
        expect(rigged.revoke).toHaveBeenCalledTimes(1);
        expect(rigged.manager.statusOf(id)).not.toBe("ended");
    });
});

describe("the token is given back on every way the session ends", () => {
    const revoked = async (rigged: Rig): Promise<void> => {
        await expect.poll(() => rigged.revoke.mock.calls.length, { timeout: 8000 }).toBe(1);
        expect(rigged.revoke).toHaveBeenCalledWith("s1");
    };

    it("when the person stops it", async () => {
        const rigged = rig();
        const id = await start(rigged);

        expect(rigged.revoke).not.toHaveBeenCalled();
        await rigged.manager.close(id);
        await revoked(rigged);
    });

    it("when the agent crashes", async () => {
        const rigged = rig();
        const id = await start(rigged);

        rigged.manager.send(id, "die");
        await revoked(rigged);
        expect(rigged.manager.statusOf(id)).toBe("ended");
    });

    it("when a change of the shell settings ends Neore's own agent's sessions", async () => {
        const rigged = rig();

        await start(rigged);
        await rigged.manager.closeFirstParty({ agents: [{ firstParty: true, key: "neore" }] } as never);
        await revoked(rigged);
        expect(rigged.revoke).toHaveBeenCalledTimes(1);
    });

    it("when its agent is signed out", async () => {
        const rigged = rig();

        await start(rigged);
        await rigged.manager.closeAgent("neore");
        await revoked(rigged);
        expect(rigged.revoke).toHaveBeenCalledTimes(1);
    });

    it("when the app quits (sent, not waited for)", async () => {
        const rigged = rig();

        await start(rigged);
        rigged.manager.killAll();
        // Called before `killAll` returns: `will-quit` cannot wait for the request.
        expect(rigged.revoke).toHaveBeenCalledTimes(1);
        expect(rigged.revoke).toHaveBeenCalledWith("s1");
    });

    it("when the start fails after the token was minted, before any session exists", async () => {
        const rigged = rig({
            spawn: () => {
                throw new Error("could not start");
            },
        });

        await expect(start(rigged)).rejects.toThrow("could not start");
        expect(rigged.mint).toHaveBeenCalledTimes(1);
        await revoked(rigged);
    });

    it("once, whatever else ends it afterwards", async () => {
        const rigged = rig();
        const id = await start(rigged);

        await rigged.manager.close(id);
        await revoked(rigged);
        rigged.manager.killAll();
        await rigged.manager.closeAgent("neore");

        expect(rigged.revoke).toHaveBeenCalledTimes(1);
    });

    it("and a revoke that fails ends nothing and is no error", async () => {
        const rigged = rig();
        const id = await start(rigged);

        rigged.revoke.mockRejectedValue(new Error("offline"));
        await expect(rigged.manager.close(id)).resolves.toBeUndefined();
        await revoked(rigged);
    });
});

describe("the pairing is going (an unpair, or a pairing to another account)", () => {
    it("ends the sessions a token was asked for and gives their tokens back first, and leaves the others running", async () => {
        const rigged = rig();
        const asked = await start(rigged);
        // A session on the person's own keys: no web start, so no token was asked for.
        const own = await rigged.manager.startSession("neore", "Neore", scratch.work);

        await rigged.manager.endGatewaySessions();

        expect(rigged.manager.statusOf(asked)).toBe("ended");
        expect(rigged.manager.statusOf(own)).not.toBe("ended");
        expect(rigged.revoke).toHaveBeenCalledTimes(1);
        expect(rigged.revoke).toHaveBeenCalledWith("s1");
        // Answered before this returned: the core can no longer sign once the pairing is gone.
        expect(rigged.gateway.live()).toEqual([]);
        await rigged.manager.close(own);
    });

    it("waits for the backend's answer to the revoke, so it is sent while the core can still sign it", async () => {
        const rigged = rig();

        await start(rigged);

        let answered = false;

        let answer!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const backend = new Promise<void>((resolve) => {
            answer = resolve;
        });

        rigged.revoke.mockImplementation(async () => {
            await backend;
            answered = true;

            return true;
        });

        const ending = rigged.manager.endGatewaySessions();

        await vi.waitFor(() => expect(rigged.revoke).toHaveBeenCalled());
        expect(answered).toBe(false);

        answer();
        await ending;
        expect(answered).toBe(true);
    });
});

describe("the token in what the person and the backend are shown", () => {
    it("never reaches the permission text, the transcript, what the observer is told, the frames the agent was sent or a log, though the agent echoes it", async () => {
        const logged: string[] = [];

        for (const name of ["debug", "error", "info", "log", "warn"] as const) {
            vi.spyOn(console, name).mockImplementation((...parts: unknown[]) => {
                logged.push(parts.map(String).join(" "));
            });
        }

        const shown: string[] = [];
        const gate: PermissionGate = {
            ask: async (request: PermissionRequest) => {
                shown.push(JSON.stringify(describePermission(request)));

                const allow = offeredOptions(request.params).find((option) => option.kind === "allow_once");

                return allow === undefined ? { outcome: "cancelled" as const } : { optionId: allow.optionId, outcome: "selected" as const };
            },
            cancelRequest: () => false,
            cancelSession: () => {},
        };
        const rigged = rig({ gate });
        const id = await start(rigged);

        rigged.manager.send(id, "leak");
        await expect.poll(() => rigged.manager.snapshot(id).turns[0]?.stopReason, { timeout: 8000 }).toBe("end_turn");

        const snapshot = JSON.stringify(rigged.manager.snapshot(id));

        // The agent echoed the token in its reply (split over two chunks), on stderr and in the title of its request.
        expect(snapshot).toContain("echoed ***");
        expect(shown[0]).toContain("Run echo ***");

        for (const [where, text] of [
            ["the transcript", snapshot],
            ["the permission window", shown.join("\n")],
            ["what the observer was told", rigged.told.join("\n")],
            ["what the host sent the agent", JSON.stringify(scratch.log().filter((entry) => entry.received !== undefined))],
            ["a log line", [...logged, ...rigged.logged].join("\n")],
            ["the plan the spawner saw", JSON.stringify(rigged.spawned.map((entry) => { return { ...entry.plan, secrets: undefined, secretsLine: undefined }; }))],
        ] as const) {
            expect(text, where).not.toContain(TOKEN);
            expect(text, where).not.toContain(TOKEN.slice(0, 9));
        }

        // The line reached the agent, once, and the protocol held.
        expect(scratch.log().filter((entry) => entry.keysLine !== undefined)).toHaveLength(1);
        expect(scratch.violations()).toEqual([]);
        await rigged.manager.closeAgent("neore");
    });
});

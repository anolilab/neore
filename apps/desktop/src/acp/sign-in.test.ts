/**
 * The sign-in check and sign-out against the real scripted agent (`testing/fake-agent.mjs`), which checks every
 * frame against the SDK's schema. `FAKE_AGENT_AUTH_FILE` stands for the agent's own stored sign-in.
 */
import { once } from "node:events";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LoginLaunch, LoginTerminal } from "../terminal/index";
import { AcpManager } from "./manager";
import { spawnAgent } from "./process";
import { RemoteAuth } from "./remote-auth";
import type { SignInAttempt } from "./sign-in";
import { AgentSignIn } from "./sign-in";
import { expectGone, Scratch } from "./testing/harness";

const SENTINEL = "sentinel-secret-5c1d";

let scratch: Scratch;
let authFile: string;

const setUp = (env: Record<string, string>, options: Partial<ConstructorParameters<typeof AgentSignIn>[0]> = {}): { manager: AcpManager; signIn: AgentSignIn } => {
    const manager = new AcpManager({
        appVersion: "9.9.9",
        onChange: () => {},
        plan: (_key, folder) => scratch.plan(env, folder),
        spawn: spawnAgent,
        startupTimeoutMs: 8000,
    });

    return { manager, signIn: new AgentSignIn({ agents: manager, folder: path.join(scratch.dir, "sign-in"), now: () => 42, ...options }) };
};

beforeEach(() => {
    scratch = new Scratch();
    authFile = path.join(scratch.dir, "agent-auth");
    writeFileSync(authFile, "");
});

afterEach(() => {
    expect(scratch.violations()).toStrictEqual([]);
    scratch.dispose();
});

describe("the sign-in check", () => {
    it("reports a signed-in agent, opening the session in the same private folder each time", async () => {
        const { signIn } = setUp({ FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_LOGOUT: "1" });

        await expect(signIn.status("fake")).resolves.toStrictEqual({ agentKey: "fake", canSignOut: true, checkedAt: 42, detail: "", methods: [], state: "signed_in" });
        await signIn.status("fake");

        const folders = scratch.log().flatMap((entry) => (entry.sessionNew === undefined ? [] : [(entry.sessionNew as { cwd: string }).cwd]));

        expect(folders).toStrictEqual([path.join(scratch.dir, "sign-in", "fake"), path.join(scratch.dir, "sign-in", "fake")]);
        expect(scratch.methods()).not.toContain("session/prompt");
    });

    it("reports a signed-out agent when it answers AUTH_REQUIRED", async () => {
        const { signIn } = setUp({ FAKE_AGENT_AUTH: "1" });

        await expect(signIn.status("fake")).resolves.toMatchObject({ canSignOut: false, detail: "", state: "signed_out" });
    });

    it("reports any other failure as unknown, in the agent's words with the user's values masked", async () => {
        const { signIn } = setUp({ API_KEY: SENTINEL, FAKE_AGENT_SESSION_ERROR: "1" });
        const status = await signIn.status("fake");

        expect(status.state).toBe("unknown");
        expect(status.detail).toContain("cannot start");
        expect(status.detail).not.toContain(SENTINEL);
    });
});

describe("signing out", () => {
    it("ends the agent's open sessions, signs it out, and reports what the agent says afterwards", async () => {
        const { manager, signIn } = setUp({ FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_LOGOUT: "1" });
        const sessionId = await manager.startSession("fake", "Fake", scratch.work);

        await expect(signIn.signOut("fake")).resolves.toMatchObject({ state: "signed_out" });
        expect(manager.statusOf(sessionId)).toBe("ended");
        expect(existsSync(authFile)).toBe(false);
        expect(scratch.methods()).toContain("logout");
    });

    it("refuses an agent that has no sign-out before ending any of its sessions", async () => {
        const { manager, signIn } = setUp({ FAKE_AGENT_AUTH_FILE: authFile });
        const sessionId = await manager.startSession("fake", "Fake", scratch.work);

        await expect(signIn.signOut("fake")).rejects.toThrow("cannot be signed out from Neore");
        expect(manager.statusOf(sessionId)).not.toBe("ended");
        expect(scratch.methods()).not.toContain("logout");
        expect(existsSync(authFile)).toBe(true);
        manager.killAll();
    });

    it("starts no session of the agent and no second sign-out while one runs", async () => {
        const { manager, signIn } = setUp({ FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_LOGOUT: "1" });
        const signingOut = signIn.signOut("fake");

        await expect(manager.startSession("fake", "Fake", scratch.work)).rejects.toThrow("being signed out");
        await expect(signIn.signOut("fake")).rejects.toThrow("already being signed out");
        await expect(signingOut).resolves.toMatchObject({ state: "signed_out" });
    });

    it("refuses a start that would replace a thread's session without ending that session", async () => {
        const { manager } = setUp({ FAKE_AGENT_AUTH_FILE: authFile });
        const running = await manager.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-1", threadId: "thread-1" });
        const gate = new EventTarget();
        const holding = manager.holdingAgent("fake", async () => {
            await once(gate, "release");
        });

        await expect(manager.startSession("fake", "Fake", scratch.work, { folderId: "f1", sessionId: "session-2", threadId: "thread-1" })).rejects.toThrow("being signed out");
        expect(manager.statusOf(running)).not.toBe("ended");
        gate.dispatchEvent(new Event("release"));
        await holding;
        manager.killAll();
    });
});

// ─── Signing in through the agent's own `authenticate` ──────────────────────

/** Starting an agent process and a second one for the check takes a moment on a loaded machine. */
const POLL = { interval: 25, timeout: 8000 };

/** An address with the given scheme, written so a formatter does not turn an insecure one into a secure one. */
const withScheme = (scheme: string, rest: string): string => `${scheme}:${rest}`;

const LINK_ENV = { FAKE_AGENT_METHODS: "link" };

/** The fake agent's own sign-in: gone from the start, back once the gate is opened. */
const signedOutSetup = (): { gate: string; open: () => void } => {
    const gate = path.join(scratch.dir, "gate");

    rmSync(authFile, { force: true });

    return { gate, open: () => writeFileSync(gate, "") };
};

const attemptOf = (signIn: AgentSignIn): SignInAttempt | undefined => signIn.attemptsNow()[0];

const stateOf = (signIn: AgentSignIn): () => string | undefined => () => attemptOf(signIn)?.state;

const logged = (key: string): unknown[] => scratch.log().flatMap((entry) => ((entry as Record<string, unknown>)[key] === undefined ? [] : [(entry as Record<string, unknown>)[key]]));

describe("the sign-in methods", { timeout: 30_000 }, () => {
    it("lists only the methods the agent runs itself and that ask for no secret, and offers a link to nothing but a sign-in connection", async () => {
        const { signIn } = setUp({ FAKE_AGENT_AUTH: "1", FAKE_AGENT_METHODS: "link,secret,terminal,browser" });
        const status = await signIn.status("fake");

        expect(status.state).toBe("signed_out");
        expect(status.methods).toStrictEqual([{ id: "device", kind: "agent", name: "Device code" }, { id: "browser", kind: "agent", name: "Browser" }]);

        const init = scratch.log().find((entry) => entry.received?.method === "initialize")?.received?.params as { clientCapabilities: { elicitation?: unknown } };

        expect(init.clientCapabilities.elicitation).toStrictEqual({ url: {} });
        // No terminal on this computer: the agent is not told it may list its login command, and none is.
        expect(init.clientCapabilities).not.toHaveProperty("auth");
    });

    it("never advertises a link or a terminal method to a session connection, and refuses what a session is asked for a link", async () => {
        const { manager } = setUp({ FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_ELICIT_IN_SESSION: "1", FAKE_AGENT_METHODS: "link" });

        await manager.startSession("fake", "Fake", scratch.work);

        const init = scratch.log().find((entry) => entry.received?.method === "initialize")?.received?.params as { clientCapabilities: Record<string, unknown> };

        expect(init.clientCapabilities).not.toHaveProperty("elicitation");
        expect(init.clientCapabilities).not.toHaveProperty("auth");
        await expect.poll(() => logged("elicitationAnswer"), POLL).toStrictEqual([expect.objectContaining({ error: expect.anything() })]);
        expect(scratch.methods()).not.toContain("authenticate");
        manager.killAll();
    });
});

describe("signing in with a link", { timeout: 30_000 }, () => {
    it("shows the link the agent asks for, opens it only when asked, and decides success by a fresh check", async () => {
        const { gate, open } = signedOutSetup();
        const opened: string[] = [];
        const changes: SignInAttempt[][] = [];
        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: gate }, {
            onChange: () => {
                changes.push(signIn.attemptsNow());
            },
            openLink: (url) => {
                opened.push(url);
            },
        });

        expect(signIn.start("fake", "device").state).toBe("starting");
        await expect.poll(stateOf(signIn), POLL).toBe("waiting");

        expect(attemptOf(signIn)).toMatchObject({
            link: { host: "login.example.com", url: "https://login.example.com/device?state=s3cret" },
            message: "Open the page and enter this code: ABCD-1234",
            methodId: "device",
            methodName: "Device code",
        });
        // Nothing opened by itself, however long the link has been shown.
        expect(opened).toStrictEqual([]);
        await expect.poll(() => logged("elicitationAnswer"), POLL).toStrictEqual([expect.objectContaining({ result: { action: "accept" } })]);

        signIn.open("fake");
        expect(opened).toStrictEqual(["https://login.example.com/device?state=s3cret"]);

        // Still waiting: the agent has not finished, and nothing says it is signed in.
        expect(attemptOf(signIn)?.state).toBe("waiting");
        open();
        await expect.poll(stateOf(signIn), POLL).toBe("signed_in");

        const done = attemptOf(signIn);

        expect(done?.status).toMatchObject({ checkedAt: 42, state: "signed_in" });
        expect(done).not.toHaveProperty("link");
        expect(done).not.toHaveProperty("message");
        expect(changes.length).toBeGreaterThan(1);
        expect(scratch.methods().filter((method) => method === "authenticate")).toHaveLength(1);
        // The check after the login asked for a session on a new process and sent no prompt.
        expect(scratch.methods()).toContain("session/new");
        expect(scratch.methods()).not.toContain("session/prompt");
    });

    it("does not call a login signed in because `authenticate` returned: the agent still says it is signed out", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_AUTHENTICATE: "silent" });

        signIn.start("fake", "device");
        await expect.poll(stateOf(signIn), POLL).toBe("failed");
        expect(attemptOf(signIn)?.error).toContain("still does not report an account");
    });

    it("fails with the agent's own words when `authenticate` is refused", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_AUTHENTICATE: "fail" });

        signIn.start("fake", "device");
        await expect.poll(stateOf(signIn), POLL).toBe("failed");
        expect(attemptOf(signIn)?.error).toBe("the provider refused this login");
    });

    it("hides any address in the agent's words when the login fails", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_AUTHENTICATE: "linkfail" });

        signIn.start("fake", "device");
        await expect.poll(stateOf(signIn), POLL).toBe("failed");
        expect(attemptOf(signIn)?.error).toBe("could not reach [link] try later");
        expect(JSON.stringify(attemptOf(signIn))).not.toContain("s3cret");
    });

    it("refuses a link that is not https, answers the agent decline, and never shows or says the address", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_LINK: withScheme("http", "//login.example.com/device?state=s3cret") });
        const seen: string[] = [];

        const unwatch = setInterval(() => {
            seen.push(JSON.stringify(signIn.attemptsNow()));
        }, 5);

        signIn.start("fake", "device");
        await expect.poll(stateOf(signIn), POLL).toBe("failed");
        clearInterval(unwatch);

        expect(attemptOf(signIn)?.error).toContain("not a plain https address");
        expect(attemptOf(signIn)).not.toHaveProperty("link");
        expect(seen.join("")).not.toContain("s3cret");
        expect(JSON.stringify(attemptOf(signIn))).not.toContain("s3cret");
        await expect.poll(() => logged("elicitationAnswer"), POLL).toStrictEqual([expect.objectContaining({ result: { action: "decline" } })]);
        expect(() => signIn.open("fake")).toThrow("no sign-in link");
    });

    it("declines a form: Neore carries no code a person would type into one", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_AUTHENTICATE: "form" });

        signIn.start("fake", "device");
        await expect.poll(stateOf(signIn), POLL).toBe("failed");
        await expect.poll(() => logged("elicitationAnswer"), POLL).toStrictEqual([expect.objectContaining({ result: { action: "decline" } })]);
        expect(attemptOf(signIn)).not.toHaveProperty("link");
    });

    it("offers no method the agent did not list, and never one that needs a secret or a terminal", async () => {
        signedOutSetup();

        const { signIn } = setUp({ FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_METHODS: "link,secret,terminal" });

        for (const methodId of ["api-key", "login", "nothing"]) {
            signIn.start("fake", methodId);
            // eslint-disable-next-line no-await-in-loop -- one attempt at a time
            await expect.poll(stateOf(signIn), POLL).toBe("failed");
            expect(attemptOf(signIn)?.error).toContain("not offered");
        }

        expect(scratch.methods()).not.toContain("authenticate");
    });

    it("rejects a key that names a folder, and returns the running attempt to a second start", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: path.join(scratch.dir, "never") });

        expect(() => signIn.start("../x", "device")).toThrow("not registered");

        const first = signIn.start("fake", "device");

        expect(signIn.start("fake", "other")).toBe(first);
        await expect(signIn.status("fake")).rejects.toThrow("sign-in of this agent is running");
        await expect(signIn.signOut("fake")).rejects.toThrow("sign-in of this agent is running");
        signIn.cancel("fake");
        await expect.poll(stateOf(signIn), POLL).toBe("cancelled");
    });

    it("waits for a method that opens the browser on this computer, and shows no link for it", async () => {
        const { gate, open } = signedOutSetup();
        const { signIn } = setUp({ FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_AUTHENTICATE: "browser", FAKE_AGENT_GATE: gate, FAKE_AGENT_METHODS: "browser" });

        signIn.start("fake", "browser");
        await expect.poll(() => logged("authChild").length, POLL).toBe(1);
        expect(attemptOf(signIn)).toMatchObject({ state: "starting" });
        expect(attemptOf(signIn)).not.toHaveProperty("link");
        open();
        await expect.poll(stateOf(signIn), POLL).toBe("signed_in");
    });

    it("stops the agent and what it started when the person cancels", async () => {
        const { gate } = signedOutSetup();
        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: gate });

        signIn.start("fake", "device");
        await expect.poll(stateOf(signIn), POLL).toBe("waiting");

        const [{ agent, helper }] = scratch.log().flatMap((entry) => {
            const row = entry as { authAgent?: number; authChild?: number };

            return row.authChild === undefined ? [] : [{ agent: row.authAgent as number, helper: row.authChild }];
        });

        signIn.cancel("fake");
        await expect.poll(stateOf(signIn), POLL).toBe("cancelled");
        expect(attemptOf(signIn)).not.toHaveProperty("link");
        await expectGone(agent);
        await expectGone(helper);
        // A cancelled attempt did not sign anything in, and the next check clears it.
        await expect(signIn.status("fake")).resolves.toMatchObject({ state: "signed_out" });
        expect(signIn.attemptsNow()).toStrictEqual([]);
    });

    it("gives up when the person takes too long, ending the agent", async () => {
        const { gate } = signedOutSetup();
        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: gate }, { deadlineMs: 2500 });

        signIn.start("fake", "device");
        await expect.poll(stateOf(signIn), { interval: 25, timeout: 8000 }).toBe("failed");
        expect(attemptOf(signIn)?.error).toContain("took too long");

        // The deadline can fall before a slow machine has the agent as far as `authenticate`; then there is no helper to look for.
        for (const agent of logged("authAgent")) {
            // eslint-disable-next-line no-await-in-loop -- one agent
            await expectGone(agent as number);
        }
    });
});

// ─── Signing in with the agent's own login command in a terminal ────────────

/** A terminal that records what it was asked to run and ends when the test says so. It has no output and takes no input, like the real one's handle. */
const fakeTerminal = (): { close: ReturnType<typeof vi.fn>; end: () => void; opened: LoginLaunch[]; terminal: { open: (login: LoginLaunch) => Promise<LoginTerminal> } } => {
    const opened: LoginLaunch[] = [];
    const close = vi.fn();
    let end: () => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
    const ended = new Promise<void>((resolve) => {
        end = resolve;
    });

    return {
        close,
        end: () => end(),
        opened,
        terminal: {
            open: async (login) => {
                opened.push(login);

                return { close, ended };
            },
        },
    };
};

const TERMINAL_ENV = { FAKE_AGENT_METHODS: "terminal" };

describe("signing in with the agent's own login command", { timeout: 30_000 }, () => {
    it("lists the login only where there is a terminal, and says so to a sign-in connection alone", async () => {
        signedOutSetup();

        const withTerminal = setUp({ ...TERMINAL_ENV, FAKE_AGENT_AUTH_FILE: authFile }, { terminal: fakeTerminal().terminal });

        await expect(withTerminal.signIn.status("fake")).resolves.toMatchObject({ methods: [{ id: "login", kind: "terminal", name: "Login command" }] });

        const init = scratch.log().find((entry) => entry.received?.method === "initialize")?.received?.params as { clientCapabilities: { auth?: unknown } };

        expect(init.clientCapabilities.auth).toStrictEqual({ terminal: true });
        // The commands behind the method stay in the main process: a status carries an id, a kind and a name.
        expect(JSON.stringify(await withTerminal.signIn.status("fake"))).not.toContain("FAKE_LOGIN_REGION");

        const without = setUp({ ...TERMINAL_ENV, FAKE_AGENT_AUTH_FILE: authFile });

        await expect(without.signIn.status("fake")).resolves.toMatchObject({ methods: [] });
    });

    it("never advertises the login command to a session connection", async () => {
        const { manager } = setUp({ ...TERMINAL_ENV, FAKE_AGENT_AUTH_FILE: authFile });

        await manager.startSession("fake", "Fake", scratch.work);

        const init = scratch.log().find((entry) => entry.received?.method === "initialize")?.received?.params as { clientCapabilities: Record<string, unknown> };

        expect(init.clientCapabilities).not.toHaveProperty("auth");
        manager.killAll();
    });

    it("runs the agent's own launch with the method's arguments and variables in the terminal, and lets a fresh check decide", async () => {
        signedOutSetup();

        const { close, end, opened, terminal } = fakeTerminal();
        const { signIn } = setUp({ ...TERMINAL_ENV, FAKE_AGENT_AUTH_FILE: authFile, PWD: "/gone" }, { terminal });

        signIn.start("fake", "login");
        await expect.poll(stateOf(signIn), POLL).toBe("waiting");

        expect(attemptOf(signIn)).toMatchObject({ methodId: "login", methodName: "Login command", terminal: true });
        expect(attemptOf(signIn)).not.toHaveProperty("link");

        const [launch] = opened;

        expect(opened).toHaveLength(1);
        expect(launch).toMatchObject({
            args: [expect.stringContaining("fake-agent.mjs"), "login"],
            command: process.execPath,
            cwd: path.join(scratch.dir, "sign-in", "fake"),
            env: { FAKE_LOGIN_REGION: "global" },
            key: "fake",
            title: "Sign in to Fake Agent",
        });
        expect(launch?.env).not.toHaveProperty("PWD");
        // The agent that listed the method is gone before its login runs, and the method was never passed to `authenticate`.
        expect(scratch.methods()).not.toContain("authenticate");

        // The command ended without success of its own: the person's login wrote the agent's own store, and a new check says so.
        writeFileSync(authFile, "");
        end();
        await expect.poll(stateOf(signIn), POLL).toBe("signed_in");
        expect(attemptOf(signIn)).not.toHaveProperty("terminal");
        expect(attemptOf(signIn)?.status).toMatchObject({ state: "signed_in" });
        // The window of a login that ended is left for the person to read, not closed.
        expect(close).not.toHaveBeenCalled();
    });

    it("does not call a login signed in because the command ended: the agent still says it is signed out", async () => {
        signedOutSetup();

        const { end, terminal } = fakeTerminal();
        const { signIn } = setUp({ ...TERMINAL_ENV, FAKE_AGENT_AUTH_FILE: authFile }, { terminal });

        signIn.start("fake", "login");
        await expect.poll(stateOf(signIn), POLL).toBe("waiting");
        end();
        await expect.poll(stateOf(signIn), POLL).toBe("failed");
        expect(attemptOf(signIn)?.error).toContain("login command ended");
    });

    it("closes the terminal, and ends the command, when the person cancels or takes too long", async () => {
        signedOutSetup();

        const cancelled = fakeTerminal();
        const first = setUp({ ...TERMINAL_ENV, FAKE_AGENT_AUTH_FILE: authFile }, { terminal: cancelled.terminal });

        first.signIn.start("fake", "login");
        await expect.poll(stateOf(first.signIn), POLL).toBe("waiting");
        first.signIn.cancel("fake");
        await expect.poll(stateOf(first.signIn), POLL).toBe("cancelled");
        expect(cancelled.close).toHaveBeenCalledTimes(1);

        const slow = fakeTerminal();
        const second = setUp({ ...TERMINAL_ENV, FAKE_AGENT_AUTH_FILE: authFile }, { deadlineMs: 2500, terminal: slow.terminal });

        second.signIn.start("fake", "login");
        await expect.poll(stateOf(second.signIn), { interval: 25, timeout: 8000 }).toBe("failed");
        expect(attemptOf(second.signIn)?.error).toContain("took too long");
        expect(slow.close).toHaveBeenCalledTimes(1);
    });

    it("closes a terminal that opens after the person cancelled", async () => {
        signedOutSetup();

        const close = vi.fn();
        let asked: () => void = () => {};
        let release: (login: LoginTerminal) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const requested = new Promise<void>((resolve) => {
            asked = resolve;
        });
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const opened = new Promise<LoginTerminal>((resolve) => {
            release = resolve;
        });
        const { signIn } = setUp({ ...TERMINAL_ENV, FAKE_AGENT_AUTH_FILE: authFile }, {
            terminal: {
                open: async () => {
                    asked();

                    return await opened;
                },
            },
        });

        signIn.start("fake", "login");
        await requested;
        signIn.cancel("fake");
        await expect.poll(stateOf(signIn), POLL).toBe("cancelled");
        release({ close, ended: new Promise<void>(() => {}) });
        await expect.poll(() => close.mock.calls.length, POLL).toBe(1);
    });

    it("fails with the reason when the terminal cannot open", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...TERMINAL_ENV, FAKE_AGENT_AUTH_FILE: authFile }, {
            terminal: {
                open: async () => {
                    throw new Error("terminal: a sign-in terminal of this agent is already open");
                },
            },
        });

        signIn.start("fake", "login");
        await expect.poll(stateOf(signIn), POLL).toBe("failed");
        expect(attemptOf(signIn)?.error).toContain("already open");
    });

    it("launches no login command when the agent's approval was taken away after its plan was made", async () => {
        signedOutSetup();

        const { opened, terminal } = fakeTerminal();
        const { manager } = setUp({ ...TERMINAL_ENV, FAKE_AGENT_AUTH_FILE: authFile });
        const approvals = (agents: string[]) => {
            return {
                agents: agents.map((key) => {
                    return { args: [], command: "x", envNames: [], firstParty: false, install: null, key, label: key, program: null };
                }),
                consents: [],
            };
        };

        // The approval is seen once, then withdrawn as the agent's process ends: the command to run was planned under the first.
        await manager.closeUnapproved(approvals(["fake"]));

        const signIn = new AgentSignIn({
            agents: {
                approvalEpoch: (key) => manager.approvalEpoch(key),
                closeAgent: async (key) => await manager.closeAgent(key),
                holdingAgent: async (key, use) => await manager.holdingAgent(key, use),
                withAgent: async (agentKey, folder, handlers, use) => {
                    const made = await manager.withAgent(agentKey, folder, handlers, use);

                    await manager.closeUnapproved(approvals([]));

                    return made;
                },
            },
            folder: path.join(scratch.dir, "sign-in"),
            now: () => 42,
            terminal,
        });

        signIn.start("fake", "login");
        await expect.poll(stateOf(signIn), POLL).toBe("failed");
        expect(attemptOf(signIn)?.error).toContain("approval changed");
        expect(opened).toHaveLength(0);
    });
});

// ─── Signing in from another device ─────────────────────────────────────────

const ATTEMPT_ID = /^[\da-f]{16}$/u;

/** The fake agent's own table of what another device may start: its link method, and nothing else. */
const REMOTE = { remoteMethods: new Map([["fake-agent", new Set(["device"])]]) };

describe("signing in from another device", { timeout: 30_000 }, () => {
    it("marks the methods another device may start, from the table and nothing the agent says", async () => {
        const { signIn } = setUp({ FAKE_AGENT_AUTH: "1", FAKE_AGENT_METHODS: "link,browser" }, REMOTE);
        const status = await signIn.status("fake");

        expect(status.methods).toStrictEqual([
            { id: "device", kind: "agent", name: "Device code", remote: true },
            { id: "browser", kind: "agent", name: "Browser" },
        ]);

        // Another agent's method of the same id is not on the table.
        const other = setUp({ FAKE_AGENT_AUTH: "1", FAKE_AGENT_METHODS: "link" }, { remoteMethods: new Map([["another-agent", new Set(["device"])]]) });

        const unmarked = await other.signIn.status("fake");

        expect(unmarked.methods).toStrictEqual([{ id: "device", kind: "agent", name: "Device code" }]);
    });

    it("starts a listed method and shows its link, never opening it, and a fresh check decides success", async () => {
        const { gate, open } = signedOutSetup();
        const opened: string[] = [];
        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: gate }, {
                ...REMOTE,
                openLink: (url) => {
                    opened.push(url);
                },
            });
        const started = signIn.start("fake", "device", { remote: true });

        expect(started).toMatchObject({ revision: 0, state: "starting" });
        expect(started.id).toMatch(ATTEMPT_ID);
        await expect.poll(stateOf(signIn), POLL).toBe("waiting");

        const waiting = attemptOf(signIn);

        expect(waiting).toMatchObject({ id: started.id, link: { host: "login.example.com" }, message: "Open the page and enter this code: ABCD-1234" });
        expect(waiting?.revision).toBeGreaterThan(0);
        expect(opened).toStrictEqual([]);
        open();
        await expect.poll(stateOf(signIn), POLL).toBe("signed_in");
        expect(attemptOf(signIn)).not.toHaveProperty("link");
        expect(opened).toStrictEqual([]);
    });

    it("refuses a method that is not on the table before `authenticate` runs, and a terminal login, but starts the same method on this computer", async () => {
        signedOutSetup();

        const { signIn } = setUp({ FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_METHODS: "link,browser,terminal" }, { ...REMOTE, terminal: fakeTerminal().terminal });

        for (const methodId of ["browser", "login"]) {
            signIn.start("fake", methodId, { remote: true });
            // eslint-disable-next-line no-await-in-loop -- one attempt at a time
            await expect.poll(stateOf(signIn), POLL).toBe("failed");
            expect(attemptOf(signIn)).toMatchObject({ error: "this sign-in method is finished on this computer", reason: "not_remote" });
        }

        expect(scratch.methods()).not.toContain("authenticate");
        expect(logged("authChild")).toStrictEqual([]);
    });

    it("lets this computer start a method that is not on the table", async () => {
        const { gate, open } = signedOutSetup();
        const { signIn } = setUp({ FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_AUTHENTICATE: "browser", FAKE_AGENT_GATE: gate, FAKE_AGENT_METHODS: "browser" }, REMOTE);

        signIn.start("fake", "browser");
        await expect.poll(() => logged("authChild").length, POLL).toBe(1);
        open();
        await expect.poll(stateOf(signIn), POLL).toBe("signed_in");
    });

    /** Longer than any test: a test that is about its end calls it itself. */
    const LINK_WAIT_MS = 3_600_000;

    it("stops a sign-in another device started that shows no link in time, ending the agent", async () => {
        const { gate } = signedOutSetup();
        const { signIn } = setUp(
            { FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_AUTHENTICATE: "browser", FAKE_AGENT_GATE: gate, FAKE_AGENT_METHODS: "browser" },
            { linkWaitMs: LINK_WAIT_MS, remoteMethods: new Map([["fake-agent", new Set(["browser"])]]) },
        );
        const timers = vi.spyOn(globalThis, "setTimeout");

        signIn.start("fake", "browser", { remote: true });

        const runOut = timers.mock.calls.find(([, ms]) => ms === LINK_WAIT_MS)?.[0];

        timers.mockRestore();
        // The wait runs out once the login has started, however long the agent takes to get there.
        await expect.poll(() => logged("authAgent"), POLL).toHaveLength(1);
        runOut?.();
        await expect.poll(stateOf(signIn), POLL).toBe("failed");
        expect(attemptOf(signIn)).toMatchObject({ reason: "no_link" });

        for (const agent of logged("authAgent")) {
            // eslint-disable-next-line no-await-in-loop -- one agent
            await expectGone(agent as number);
        }
    });

    it("sends no `authenticate` for a sign-in cancelled while the agent was still starting", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: path.join(scratch.dir, "never") }, REMOTE);

        signIn.start("fake", "device", { remote: true });
        signIn.cancel("fake");
        await expect.poll(stateOf(signIn), POLL).toBe("cancelled");
        // The agent still finishes its handshake; it is then stopped without being asked to log in.
        await expect.poll(() => scratch.methods().includes("initialize"), POLL).toBe(true);
        await new Promise((resolve) => {
            // repo-rule-disable-next-line real-delay-in-test -- `authenticate` must not be called, and only a wait can show that a call does not come
            setTimeout(resolve, 200);
        });
        expect(scratch.methods()).not.toContain("authenticate");
    });

    it("says a sign-in is running from its start to its end, for the quit question", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: path.join(scratch.dir, "never") }, REMOTE);

        expect(signIn.hasRunning()).toBe(false);
        signIn.start("fake", "device", { remote: true });
        expect(signIn.hasRunning()).toBe(true);
        await expect.poll(stateOf(signIn), POLL).toBe("waiting");
        expect(signIn.hasRunning()).toBe(true);
        signIn.cancel("fake");
        await expect.poll(stateOf(signIn), POLL).toBe("cancelled");
        expect(signIn.hasRunning()).toBe(false);
    });

    it("does not hand a sign-in started on this computer to another device", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: path.join(scratch.dir, "never") }, REMOTE);
        const local = signIn.start("fake", "device");

        expect(() => signIn.start("fake", "device", { remote: true })).toThrow("running on this computer");
        expect(signIn.start("fake", "device")).toBe(local);
        signIn.cancel("fake");
        await expect.poll(stateOf(signIn), POLL).toBe("cancelled");
    });

    it("answers a wait when the attempt changes, and with where it is when nothing does", async () => {
        const { gate, open } = signedOutSetup();
        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: gate }, REMOTE);
        const { id } = signIn.start("fake", "device", { remote: true });

        await expect.poll(stateOf(signIn), POLL).toBe("waiting");

        const waiting = attemptOf(signIn) as SignInAttempt;

        // Already past what the caller saw: at once.
        await expect(signIn.changedSince("fake", id, 0, 5000)).resolves.toMatchObject({ revision: waiting.revision, state: "waiting" });
        // Nothing new: where it is, after the time.
        const quiet = await signIn.changedSince("fake", id, waiting.revision, 150);

        expect(quiet).toMatchObject({ revision: waiting.revision, state: "waiting" });

        const next = signIn.changedSince("fake", id, waiting.revision, 8000);

        open();
        await expect(next).resolves.toMatchObject({ state: "signed_in" });
        // Another attempt's id, or none: nothing.
        await expect(signIn.changedSince("fake", "0000", 0, 50)).resolves.toBeUndefined();
        expect(signIn.attemptOf("fake", "0000")).toBeUndefined();
    });

    it("ends the sign-ins other devices started when told, and leaves one started here", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: path.join(scratch.dir, "never") }, REMOTE);

        signIn.start("fake", "device", { remote: true });
        await expect.poll(stateOf(signIn), POLL).toBe("waiting");
        signIn.cancelRemote();
        await expect.poll(stateOf(signIn), POLL).toBe("cancelled");

        // Started here, it is not another device's to end.
        signIn.start("fake", "device");
        await expect.poll(stateOf(signIn), POLL).toBe("waiting");
        signIn.cancelRemote();
        await new Promise((resolve) => {
            // repo-rule-disable-next-line real-delay-in-test -- the attempt must still be waiting after a cancel of the remote: only a wait shows that nothing changed
            setTimeout(resolve, 150);
        });
        expect(attemptOf(signIn)?.state).toBe("waiting");
        signIn.cancel("fake");
        await expect.poll(stateOf(signIn), POLL).toBe("cancelled");
    });
});

// ─── The calls another device sends ─────────────────────────────────────────

describe("the calls another device sends", { timeout: 30_000 }, () => {
    const remote = (signIn: AgentSignIn): RemoteAuth => new RemoteAuth(() => signIn);
    const parse = (document: string): Record<string, unknown> => JSON.parse(document) as Record<string, unknown>;

    it("answers a status with the state and the methods, and refuses to start a second process while a sign-in runs", async () => {
        const { gate } = signedOutSetup();
        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: gate }, REMOTE);
        const calls = remote(signIn);

        expect(parse(await calls.answer({ agentKey: "fake", kind: "authStatus" }))).toStrictEqual({
            canSignOut: false,
            kind: "status",
            methods: [{ id: "device", kind: "agent", name: "Device code", remote: true }],
            state: "signed_out",
        });

        const started = parse(await calls.answer({ agentKey: "fake", kind: "authStart", methodId: "device" }));

        expect(started).toMatchObject({ kind: "attempt", link: "https://login.example.com/device?state=s3cret", state: "waiting" });
        // While it runs, a status is the sign-in itself.
        expect(parse(await calls.answer({ agentKey: "fake", kind: "authStatus" }))).toMatchObject({ attemptId: started.attemptId, state: "waiting" });
        signIn.cancel("fake");
        await expect.poll(stateOf(signIn), POLL).toBe("cancelled");
    });

    it("does not hand a sign-in started on this computer to another device through a status", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: path.join(scratch.dir, "never") }, REMOTE);

        signIn.start("fake", "device");
        await expect.poll(stateOf(signIn), POLL).toBe("waiting");
        await expect(remote(signIn).answer({ agentKey: "fake", kind: "authStatus" })).rejects.toThrow("sign_in_busy");
        signIn.cancel("fake");
        await expect.poll(stateOf(signIn), POLL).toBe("cancelled");
    });

    it("waits for the end of a sign-in and reports it signed in, with no link left in the answer", async () => {
        const { gate, open } = signedOutSetup();
        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: gate }, REMOTE);
        const calls = remote(signIn);
        const started = parse(await calls.answer({ agentKey: "fake", kind: "authStart", methodId: "device" }));
        const waiting = calls.answer({ action: "wait", agentKey: "fake", attemptId: started.attemptId as string, kind: "authStep", seen: started.revision as number });

        open();

        const done = parse(await waiting);

        expect(done).toMatchObject({ attemptId: started.attemptId, state: "signed_in" });
        expect(done).not.toHaveProperty("link");
        expect(done).not.toHaveProperty("message");
        expect(done.revision).toBeGreaterThan(started.revision as number);
    });

    it("cancels the sign-in it names, and answers a stale or unknown attempt with a fixed word", async () => {
        signedOutSetup();

        const { signIn } = setUp({ ...LINK_ENV, FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_GATE: path.join(scratch.dir, "never") }, REMOTE);
        const calls = remote(signIn);
        const started = parse(await calls.answer({ agentKey: "fake", kind: "authStart", methodId: "device" }));

        await expect(calls.answer({ action: "cancel", agentKey: "fake", attemptId: "0000", kind: "authStep", seen: 0 })).rejects.toThrow("no_such_attempt");

        const cancelled = parse(await calls.answer({ action: "cancel", agentKey: "fake", attemptId: started.attemptId as string, kind: "authStep", seen: 0 }));

        expect(cancelled).toMatchObject({ reason: "cancelled", state: "cancelled" });
        expect(cancelled).not.toHaveProperty("link");
        await expect(calls.answer({ action: "wait", agentKey: "fake", attemptId: "0000", kind: "authStep", seen: 0 })).rejects.toThrow("no_such_attempt");
    });

    it("refuses a method that is not on the table with the attempt's own fixed reason, before `authenticate`", async () => {
        signedOutSetup();

        const { signIn } = setUp({ FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_METHODS: "link,browser" }, REMOTE);
        const document = parse(await remote(signIn).answer({ agentKey: "fake", kind: "authStart", methodId: "browser" }));

        expect(document).toMatchObject({ reason: "not_remote", state: "failed" });
        expect(scratch.methods()).not.toContain("authenticate");
    });

    it("signs the agent out and says so in the words of a status; an agent without a sign-out is refused with a word", async () => {
        const { signIn } = setUp({ FAKE_AGENT_AUTH_FILE: authFile, FAKE_AGENT_LOGOUT: "1" }, REMOTE);

        expect(parse(await remote(signIn).answer({ action: "sign_out", agentKey: "fake", kind: "authStep", seen: 0 }))).toMatchObject({ kind: "status", state: "signed_out" });

        const { signIn: without } = setUp({ FAKE_AGENT_AUTH_FILE: authFile }, REMOTE);

        await expect(remote(without).answer({ action: "sign_out", agentKey: "fake", kind: "authStep", seen: 0 })).rejects.toThrow("cannot_sign_out");
    });
});

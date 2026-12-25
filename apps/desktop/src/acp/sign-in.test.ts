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
                    return { args: [], command: "x", envNames: [], firstParty: false, install: null, key, label: key };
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

/**
 * Whether a coding agent on this computer is signed in to its own account, signing it in, and signing it out.
 *
 * Neore keeps no credential: the agent's sign-in stays in its own store. The state is asked of the agent itself, by
 * opening a session (`session/new`) on a short-lived connection that sends no prompt: `AUTH_REQUIRED` means signed
 * out, a session id means signed in, anything else is unknown, with the agent's own error text. The session is
 * opened in one stable private folder per agent, because some agents keep a record per folder they were opened in,
 * and a new folder per check would add one each time. A sign-out is the agent's own `logout`, and ends every open
 * session of that agent first, since they ran under the account that is going away.
 *
 * A sign-in is the agent's own `authenticate` with one of the methods it offers, on a connection of its own that is
 * never a session's. While it runs the agent may ask for a link to be shown (`elicitation/create`, URL mode): the link
 * comes from the agent and is untrusted, so only a plain `https` address is kept, its host is shown first, and it is
 * opened only when the person clicks, through `openLink`. Nothing here reads, relays or stores a login code or a token,
 * writes to a login's input, or logs a link; a method that needs a secret is never offered. Success is never taken from
 * `authenticate` returning: a fresh check (`probe`) on a new process decides.
 *
 * A `terminal` method is the agent's own login command: the agent's launch plus the method's arguments, run in a terminal window
 * of this app that the person types into. That window is all Neore keeps of it: it learns when the command ended and can close it,
 * and nothing else (`LoginTerminal` has no output to read and no input to write), so a code the person pastes goes from their
 * keyboard to the agent's own prompt. The method is never passed to `authenticate`, and the fresh check decides here as well.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";

import type { LoginLaunch, LoginTerminal } from "../terminal/index";
import { CannotSignOutError } from "./cannot-sign-out";
import type { AcpManager } from "./manager";
import type { SignInMethod, TerminalLogin } from "./protocol";
import { authenticate, logout, METHOD, openNewSession, urlElicitation } from "./protocol";
import type { RemoteMethods } from "./remote-sign-in";
import { isRemoteMethod, REMOTE_SIGN_IN_METHODS } from "./remote-sign-in";
import { METHOD_NOT_FOUND, RpcError } from "./rpc-error";
import type { SignInAttempt } from "./sign-in-attempt";
import { Attempt, REMOTE_LINK_WAIT_MS } from "./sign-in-attempt";
import { capSignInMessage, parseSignInLink } from "./sign-in-link";
import { AgentSignedOutError } from "./signed-out";

export type SignInState = "signed_in" | "signed_out" | "unknown";

export interface SignInStatus {
    agentKey: string;
    /** The agent advertised `logout`. */
    canSignOut: boolean;
    checkedAt: number;
    /** For `unknown`: why, in the agent's words with the user's secret values masked. */
    detail: string;
    /** How the agent can sign in on its own, without a secret from the person. Empty when it cannot be told. */
    methods: SignInMethod[];
    state: SignInState;
}

export type { AttemptState, SignInAttempt } from "./sign-in-attempt";

/** The core's agent keys; a key outside them cannot name a folder outside the checks' folder. */
const AGENT_KEY = /^[a-z0-9-]{1,40}$/u;

/** How long the check waits for the agent to open (or refuse) the session. */
const CHECK_TIMEOUT_MS = 20_000;

/** How long a sign-in may wait for the person before it ends: the person has all this time to finish in the browser. */
const SIGN_IN_DEADLINE_MS = 10 * 60_000;

const MAX_ERROR_LENGTH = 300;

/** Anything that looks like an address, in whatever case or form an agent quotes it. */
const ADDRESS = /\b[a-z][a-z0-9+.-]*:\/\/\S+/giu;

export interface SignInOptions {
    agents: Pick<AcpManager, "approvalEpoch" | "closeAgent" | "holdingAgent" | "withAgent">;
    /** Sign-in takes this long to give up waiting for the person. */
    deadlineMs?: number;
    /** The folder the checks of all agents are opened in: one subfolder per agent, made private. */
    folder: string;
    /** How long a sign-in started from another device may go without showing a link; a test shortens it. */
    linkWaitMs?: number;
    now?: () => number;
    /** Something about an attempt changed: read `attempts()` again. */
    onChange?: () => void;
    /** Opens a link in the system browser. Called only from `open`, which the person's click reaches, and only with an `https` link. */
    openLink?: (url: string) => void;
    /** Which methods another device may start; the fixed table unless a test names its own. */
    remoteMethods?: RemoteMethods;
    /** Where an agent's own login command runs: this app's terminal window. Without it the agents are not offered `terminal` methods. */
    terminal?: { open: (login: LoginLaunch) => Promise<LoginTerminal> };
    timeoutMs?: number;
}

/** Closes a terminal that opens after the sign-in was stopped; one that never opens has nothing to close. */
const closeWhenOpen = async (opening: Promise<LoginTerminal>): Promise<void> => {
    try {
        const login = await opening;

        login.close();
    } catch {
        // It did not open: there is no window.
    }
};

/** What the agent's own login command runs as: its spawn plan with the method's arguments and variables added. */
interface LoginCommand {
    args: string[];
    command: string;
    env: Record<string, string>;
    title: string;
}

const loginCommand = (plan: { args: string[]; command: string; env: Record<string, string> }, login: TerminalLogin, agent: string): LoginCommand => {
    // The plan's `PWD` names the scratch folder of the handshake, which is gone by now: the terminal sets its own.
    const base = Object.fromEntries(Object.entries(plan.env).filter(([name]) => name !== "PWD"));

    return {
        args: [...plan.args, ...login.args],
        command: plan.command,
        env: { ...base, ...login.env },
        title: `Sign in to ${agent}`,
    };
};

/** A connection opened to check or sign in is not a session: an agent that asks it for a link is answered `decline`, and anything else is refused. */
const declineLinks = async (method: string): Promise<unknown> => {
    if (method === METHOD.createElicitation) {
        return { action: "decline" };
    }

    throw new RpcError(METHOD_NOT_FOUND, "method not found");
};

/** What an agent asks of a sign-in connection: a link to show, and nothing else. */
const answerRequest = async (attempt: Attempt, method: string, params: unknown): Promise<unknown> => {
    if (method !== METHOD.createElicitation) {
        throw new RpcError(METHOD_NOT_FOUND, "method not found");
    }

    const asked = urlElicitation(params);

    if (asked === undefined || attempt.ended !== undefined) {
        return { action: "decline" };
    }

    const link = parseSignInLink(asked.url);

    if (link === undefined) {
        // The person is told why, without the address.
        attempt.refuse();

        return { action: "decline" };
    }

    // Only the first link is shown: a later one cannot replace what the person is looking at before they click.
    if (attempt.snapshot.link === undefined) {
        attempt.update({ link, message: capSignInMessage(attempt.masked(asked.message)), state: "waiting" });
    }

    // Accepted at once, later links too: a decline makes the agent cancel its own login.
    return { action: "accept" };
};

const fail = (attempt: Attempt, error: Error): void => {
    switch (attempt.ended) {
        case "cancelled": {
            attempt.finish("cancelled", { reason: "cancelled" });

            return;
        }

        case "deadline": {
            attempt.finish("failed", { error: "the sign-in took too long and was stopped", reason: "timed_out" });

            return;
        }

        case "no_link": {
            attempt.finish("failed", { error: "the agent sent no sign-in link. Sign in on this computer instead", reason: "no_link" });

            return;
        }

        case "not_remote": {
            attempt.finish("failed", { error: "this sign-in method is finished on this computer", reason: "not_remote" });

            return;
        }

        case "refused": {
            attempt.finish("failed", { error: "the agent offered a sign-in link that is not a plain https address, so it was not shown", reason: "link_refused" });

            return;
        }

        default: {
            // The agent's words can quote the link it showed, in a form that differs from the parsed one: any address is hidden.
            attempt.finish("failed", { error: error.message.replaceAll(ADDRESS, "[link]").slice(0, MAX_ERROR_LENGTH), reason: "agent_error" });
        }
    }
};

export class AgentSignIn {
    private readonly attempts = new Map<string, Attempt>();

    private readonly now: () => number;

    private readonly signingOut = new Set<string>();

    /** Told whenever an attempt changes, so a device waiting for news is answered. */
    private readonly watchers = new Set<() => void>();

    public constructor(private readonly options: SignInOptions) {
        this.now = options.now ?? Date.now;
    }

    /** What the agent says about its account now. Refused while a sign-in of the agent runs: two processes would share one login. */
    public async status(agentKey: string): Promise<SignInStatus> {
        this.refuseWhileSigningIn(agentKey);
        this.attempts.delete(agentKey);

        return await this.probe(agentKey);
    }

    /** A sign-in is running: quitting now would cut it off. */
    public hasRunning(): boolean {
        for (const attempt of this.attempts.values()) {
            if (attempt.running) {
                return true;
            }
        }

        return false;
    }

    /** Every sign-in this app run has started, running or over, until the next check of that agent. */
    public attemptsNow(): SignInAttempt[] {
        return Array.from(this.attempts, ([, attempt]) => attempt.snapshot);
    }

    /**
     * Signs the agent in with one of the methods it offers on a connection that is only for this. `methodId` is checked against
     * the agent's own list, so the window cannot name anything the agent did not offer. A running sign-in of the agent is returned
     * as it is. The answer is the attempt as it starts: its link and result arrive through `onChange`.
     */
    public start(agentKey: string, methodId: string, options: { remote?: boolean } = {}): SignInAttempt {
        const running = this.attempts.get(agentKey);
        const remote = options.remote === true;

        if (running?.running === true) {
            // A sign-in the person started here is not handed to another device: it may be a terminal login, or hold a link meant for this window.
            if (remote && !running.remote) {
                throw new Error("a sign-in of this agent is running on this computer");
            }

            return running.snapshot;
        }

        if (!AGENT_KEY.test(agentKey)) {
            throw new Error("that agent is not registered");
        }

        if (this.signingOut.has(agentKey)) {
            throw new Error("the agent is being signed out");
        }

        // Reserved before anything is awaited: a second start arriving meanwhile returns this one instead of opening another agent.
        const attempt = new Attempt(
            agentKey,
            methodId,
            () => {
                this.options.onChange?.();

                for (const watcher of this.watchers) {
                    watcher();
                }
            },
            remote,
        );

        this.attempts.set(agentKey, attempt);
        attempt.armDeadline(this.options.deadlineMs ?? SIGN_IN_DEADLINE_MS);

        if (remote) {
            attempt.armLinkWait(this.options.linkWaitMs ?? REMOTE_LINK_WAIT_MS);
        }

        // Not awaited: the outcome is the attempt's state, told through `onChange`.
        void this.run(attempt);

        return attempt.snapshot;
    }

    /** Ends the agent's running sign-in: its process is stopped, so nothing it started can finish the login afterwards. */
    public cancel(agentKey: string): SignInAttempt | undefined {
        const attempt = this.attempts.get(agentKey);

        if (attempt?.running === true) {
            attempt.stop("cancelled");
        }

        return attempt?.snapshot;
    }

    /** The agent's attempt, when `attemptId` is the one it has now: an attempt that has been replaced is not the caller's any more. */
    public attemptOf(agentKey: string, attemptId: string): SignInAttempt | undefined {
        const attempt = this.attempts.get(agentKey);

        return attempt?.snapshot.id === attemptId ? attempt.snapshot : undefined;
    }

    /**
     * The attempt as soon as it has moved past `seen` (or has ended), else as it is after `ms`. `undefined` when the agent has no such attempt.
     * Not a poll: it waits on the attempt's own changes.
     */
    public async changedSince(agentKey: string, attemptId: string, seen: number, ms: number): Promise<SignInAttempt | undefined> {
        const attempt = this.attempts.get(agentKey);

        if (attempt?.snapshot.id !== attemptId) {
            return undefined;
        }

        if (attempt.snapshot.revision > seen || !attempt.running || ms <= 0) {
            return attempt.snapshot;
        }

        const started = Date.now();

        await new Promise<void>((resolve) => {
            const done = (): void => {
                clearTimeout(timer);
                this.watchers.delete(done);
                resolve();
            };
            const timer = setTimeout(done, ms);

            this.watchers.add(done);
        });

        return await this.changedSince(agentKey, attemptId, seen, ms - (Date.now() - started));
    }

    /** Ends every sign-in another device started: the person turned the switch off, so nobody may finish one. */
    public cancelRemote(): void {
        for (const attempt of this.attempts.values()) {
            if (attempt.running && attempt.remote) {
                attempt.stop("cancelled");
            }
        }
    }

    /** Opens the link of the agent's waiting sign-in in the system browser. The window names the agent, never the link. */
    public open(agentKey: string): void {
        const attempt = this.attempts.get(agentKey);
        const link = attempt?.running === true && attempt.ended === undefined ? attempt.snapshot.link : undefined;

        if (link === undefined || this.options.openLink === undefined) {
            throw new Error("there is no sign-in link to open");
        }

        // The link was checked when it arrived; the opener is the second gate and takes `https` only.
        this.options.openLink(link.url);
    }

    /**
     * Ends the agent's open sessions, asks it to sign out, then checks again: the answer is what the agent says now. No
     * session of the agent can start meanwhile, and an agent that cannot sign out is refused before any session ends.
     */
    public async signOut(agentKey: string): Promise<SignInStatus> {
        const { agents } = this.options;

        this.refuseWhileSigningIn(agentKey);
        this.attempts.delete(agentKey);
        this.signingOut.add(agentKey);

        // The connection hands an error back as its own, so the kind of this one is kept here.
        let unsupported = false;

        try {
            return await agents.holdingAgent(agentKey, async () => {
                await agents.withAgent(agentKey, null, {}, async ({ connection, handshake }) => {
                    if (!handshake.canLogout) {
                        unsupported = true;

                        throw new Error("this agent cannot be signed out from Neore. Use the agent's own sign-out");
                    }

                    await agents.closeAgent(agentKey);
                    await logout(connection, this.options.timeoutMs ?? CHECK_TIMEOUT_MS);
                });

                return await this.probe(agentKey);
            });
        } catch (error) {
            throw unsupported ? new CannotSignOutError((error as Error).message) : error;
        } finally {
            this.signingOut.delete(agentKey);
        }
    }

    private async probe(agentKey: string): Promise<SignInStatus> {
        const { timeoutMs = CHECK_TIMEOUT_MS } = this.options;
        let canSignOut = false;
        let methods: SignInMethod[] = [];

        try {
            // Inside: a folder that cannot be made (a full or read-only disk) is an answer of "unknown", like any other failure.
            const folder = await this.folderOf(agentKey);

            return await this.options.agents.withAgent(agentKey, null, { authTerminal: this.options.terminal !== undefined, request: declineLinks }, async ({ connection, handshake, scrub }) => {
                canSignOut = handshake.canLogout;
                methods = handshake.authMethods.map((method) =>
                    method.kind === "agent" && isRemoteMethod(handshake.agentId, method.id, this.options.remoteMethods ?? REMOTE_SIGN_IN_METHODS) ? { ...method, remote: true } : method,
                );

                try {
                    await openNewSession(connection, folder, timeoutMs);

                    return this.result(agentKey, "signed_in", canSignOut, methods);
                } catch (error) {
                    if (error instanceof AgentSignedOutError) {
                        return this.result(agentKey, "signed_out", canSignOut, methods);
                    }

                    return this.result(agentKey, "unknown", canSignOut, methods, scrub((error as Error).message));
                }
            });
        } catch (error) {
            // No folder, or the agent did not start or finish the handshake; `withAgent` already masked its words.
            return this.result(agentKey, "unknown", canSignOut, methods, (error as Error).message);
        }
    }

    private refuseWhileSigningIn(agentKey: string): void {
        if (this.attempts.get(agentKey)?.running === true) {
            throw new Error("a sign-in of this agent is running. Finish or cancel it first");
        }
    }

    /** Runs one attempt to its end. It never throws: every outcome is the attempt's state. */
    private async run(attempt: Attempt): Promise<void> {
        const { agentKey, methodId } = attempt.snapshot;

        // Read before the agent's plan is made: a login command is launched only if the approval is still the one it was planned under.
        const approval = this.options.agents.approvalEpoch(agentKey);

        try {
            // A cancel while the agent is still starting ends the attempt here, and the agent's process is stopped once it is up.
            const stopped = new Promise<never>((_resolve, reject) => {
                if (attempt.signal.aborted) {
                    reject(new Error("stopped"));
                }

                attempt.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
            });
            const signingIn = this.options.agents.withAgent(
                agentKey,
                null,
                {
                    authTerminal: this.options.terminal !== undefined,
                    request: async (method, params) => await answerRequest(attempt, method, params),
                },
                async ({ connection, handshake, plan, scrub }): Promise<LoginCommand | undefined> => {
                    attempt.maskWith(scrub);

                    const method = handshake.authMethods.find((candidate) => candidate.id === methodId);

                    if (method === undefined) {
                        throw new Error("that sign-in method is not offered by the agent");
                    }

                    // Another device starts only a method known to send a link: one that opens a browser here, or a terminal login, is finished here.
                    // Judged after the handshake, which names the agent, and before `authenticate` or a terminal, so nothing of it has started.
                    if (attempt.remote && (method.kind !== "agent" || !isRemoteMethod(handshake.agentId, method.id, this.options.remoteMethods ?? REMOTE_SIGN_IN_METHODS))) {
                        throw attempt.refuseRemote();
                    }

                    attempt.update({ methodName: method.name });

                    if (method.kind === "terminal") {
                        // ACP: a `terminal` method is never passed to `authenticate`; the agent's own command is run instead, once this connection is closed.
                        const login = handshake.terminalLogins.find((candidate) => candidate.id === method.id);

                        if (login === undefined) {
                            throw new Error("that sign-in method is not offered by the agent");
                        }

                        return loginCommand(plan, login, handshake.agentName || agentKey);
                    }

                    // Cancelled while the agent was starting: `authenticate` is not sent, or the agent would begin a login nobody is waiting for.
                    if (attempt.signal.aborted) {
                        throw new Error("stopped");
                    }

                    await Promise.race([authenticate(connection, method.id), stopped]);

                    return undefined;
                },
            );

            const command = await Promise.race([signingIn, stopped]);

            if (command !== undefined) {
                await this.finishInTerminal(attempt, command, stopped, approval);
            }

            // The agent's process is gone. What it says now, on a new one, is the result.
            const status = await this.probe(agentKey);

            if (status.state === "signed_in") {
                attempt.finish("signed_in", { status });
            } else {
                attempt.finish("failed", {
                    error:
                        command === undefined
                            ? "the agent finished signing in but still does not report an account"
                            : "the login command ended but the agent still does not report an account. Its own words are in the terminal window",
                    reason: "not_signed_in",
                });
            }
        } catch (error) {
            fail(attempt, error as Error);
        }
    }

    /**
     * Runs the agent's login command in a terminal window and waits for it to end. Cancel and the deadline close the window, which ends the
     * command; a command that ended on its own leaves the window open, so the person can read what it said.
     */
    private async finishInTerminal(attempt: Attempt, command: LoginCommand, stopped: Promise<never>, approval: number): Promise<void> {
        const { terminal } = this.options;

        if (terminal === undefined) {
            throw new Error("there is no terminal on this computer to run the login in");
        }

        const { agentKey } = attempt.snapshot;
        const cwd = await this.folderOf(agentKey);

        // Right before the launch, nothing awaited in between: the agent can have been revoked, removed or changed while its process stopped.
        if (this.options.agents.approvalEpoch(agentKey) !== approval) {
            throw new Error("the agent's approval changed before its login command could start. Start the sign-in again");
        }

        const opening = terminal.open({ ...command, cwd, key: agentKey });
        let login: LoginTerminal;

        try {
            login = await Promise.race([opening, stopped]);
        } catch (error) {
            // Cancelled while the window was opening: it is closed as soon as it exists.
            void closeWhenOpen(opening);

            throw error;
        }

        attempt.update({ state: "waiting", terminal: true });

        try {
            await Promise.race([login.ended, stopped]);
        } catch (error) {
            login.close();

            throw error;
        }
    }

    private result(agentKey: string, state: SignInState, canSignOut: boolean, methods: SignInMethod[], detail = ""): SignInStatus {
        return { agentKey, canSignOut, checkedAt: this.now(), detail, methods, state };
    }

    private async folderOf(agentKey: string): Promise<string> {
        // The folder is made before the core refuses an unknown agent, and the window's key is only length-checked: a key
        // with `/` or `..` would otherwise name a folder outside this one.
        if (!AGENT_KEY.test(agentKey)) {
            throw new Error("that agent is not registered");
        }

        const folder = path.join(this.options.folder, agentKey);

        await mkdir(folder, { mode: 0o700, recursive: true });

        return folder;
    }
}

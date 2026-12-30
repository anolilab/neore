/**
 * The protocol this host speaks, and why.
 *
 * - **ACP version 1** (`protocolVersion: 1`), the stable line of `@agentclientprotocol/sdk` 2.8.0. The SDK's
 * `v2` entrypoints are marked experimental and are not used. `protocol.test.ts` pins this number and every
 * frame the host sends against the SDK's own schemas.
 * - **No SDK at runtime.** The SDK is a devDependency: its types and zod schemas check our frames in tests. The
 * host sends a handful of frames and must control each one (a consent gate before spawn, a permission answer
 * that only Rust may fill in), so a ~150-line JSON-RPC client (`jsonrpc.ts`) is smaller than the SDK's
 * connection layer, and keeps zod and 8 MB of package out of the main-process bundle.
 * - **No client-side file system.** The host advertises `fs.readTextFile` and `fs.writeTextFile` as false, so an
 * agent runs its own file tools under its own permission prompts. Any `fs/*` request is answered "method not found".
 * - **Terminals only in the device sandbox, and only on this computer.** A session whose folder is on this computer
 * advertises `terminal` and serves `terminal/*` from the main process, each command a once-only permission request
 * run by the Rust core in the `shell_run` sandbox (`terminals.ts`). A session on a server advertises `terminal` as
 * false: its commands would otherwise run here, not there.
 * - **Neore stores no credential for an agent.** A sign-in stays in the agent's own store on this computer. Whether an
 * agent is signed in is asked by opening a session (`sign-in.ts`), and a sign-out is the agent's own `logout`.
 * - **`authenticate` and URL elicitation only on a sign-in connection.** `elicitation.url` is advertised on a connection opened to
 * sign in and on no other (`offers.elicitationUrl`), so an agent has no reason to send a link anywhere else. The same holds for
 * `auth.terminal` (`offers.authTerminal`): only a sign-in connection advertises it, so a session connection is never offered a login command.
 * - **Form questions only on a session connection** (`offers.elicitationForm`, `question.ts`): `elicitation.form` is advertised by
 * a coding-agent session (new, resumed or forked), and by no sign-in, probe or import connection, which have no turn and no
 * person to answer. The shape is `elicitation/create` with `mode: "form"` of `@agentclientprotocol/sdk` 2.8.0 (ACP v1): the
 * agent sends `requestedSchema` and `message`, and the client answers `accept` with `content`, `decline` or `cancel`
 * (`CreateElicitationResponse`). A secret is never collected by a form; the agent withdraws a request with `$/cancel_request`.
 */
import type {
    AuthenticateRequest,
    InitializeRequest,
    InitializeResponse,
    ListSessionsRequest,
    LoadSessionRequest,
    LogoutRequest,
    McpServer,
    NewSessionRequest,
    PromptRequest,
    SetSessionConfigOptionRequest,
    SetSessionModeRequest,
} from "@agentclientprotocol/sdk";
import type { ForkSessionRequest } from "@agentclientprotocol/sdk/unstable";
import { cutText } from "@neore/ai/utils";

import { frameContext } from "./context-frame";
import type { JsonRpcConnection } from "./jsonrpc";
import { LoadWatch } from "./load-watch";
import { RpcError } from "./rpc-error";
import { modelUnavailableOf } from "./saved-model";
import { AgentSignedOutError } from "./signed-out";
import type { AgentCapabilities } from "./types";

export const PROTOCOL_VERSION = 1;

export const METHOD = {
    authenticate: "authenticate",
    cancel: "session/cancel",
    cancelRequest: "$/cancel_request",
    createElicitation: "elicitation/create",
    forkSession: "session/fork",
    initialize: "initialize",
    listSessions: "session/list",
    loadSession: "session/load",
    logout: "logout",
    newSession: "session/new",
    processes: "neore/processes",
    prompt: "session/prompt",
    quotaStatus: "quota/status",
    quotaStatusUpdate: "quota/status_update",
    requestPermission: "session/request_permission",
    sessionUpdate: "session/update",
    setConfigOption: "session/set_config_option",
    setMode: "session/set_mode",
    steer: "neore/steer",
    stopProcess: "neore/stopProcess",
    terminalCreate: "terminal/create",
    terminalKill: "terminal/kill",
    terminalOutput: "terminal/output",
    terminalRelease: "terminal/release",
    terminalWaitForExit: "terminal/wait_for_exit",
} as const;

/** `AUTH_REQUIRED` in the ACP error codes. */
const AUTH_REQUIRED = -32_000;

const STARTUP_TIMEOUT_MS = 20_000;
const FORK_TIMEOUT_MS = 120_000;

/** The app's own refusal of an agent that speaks another ACP version: its text is Neore's, never the agent's. */
export class AgentVersionError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Hands the answer of a request that outlived its timeout to `onLate`, once `isExpired` says the timeout has passed. Nothing waits
 * for it: the caller has already been answered.
 */
const deliverLate = <Value>(promise: Promise<Value>, isExpired: () => boolean, onLate: (value: Value) => void): void => {
    // Fire and forget: nothing awaits the late answer, and the caller has already been answered.
    /* eslint-disable unicorn/prefer-await */
    promise
        .then((value) => isExpired() ? onLate(value) : undefined)
        .catch(() => {});
    /* eslint-enable unicorn/prefer-await */
};

export const withTimeout = async <Value>(promise: Promise<Value>, ms: number, message: string, onLate?: (value: Value) => void): Promise<Value> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;

    // The timeout does not cancel the request: an answer that arrives after it is handed to `onLate`, not dropped.
    if (onLate !== undefined) {
        deliverLate(promise, () => expired, onLate);
    }

    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    expired = true;
                    reject(new Error(message));
                }, ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
};

const displayName = (info: { name?: unknown; title?: unknown }): string => {
    if (typeof info.title === "string") {
        return info.title;
    }

    return typeof info.name === "string" ? info.name : "";
};

/**
 * A way to sign in that asks the person for no secret: `agent`, which the agent runs itself (`authenticate`), or `terminal`, the
 * agent's own login command that the person finishes in a terminal on this computer (`TerminalLogin`).
 */
export interface SignInMethod {
    id: string;
    kind: "agent" | "terminal";
    name: string;
    /** Another device may start it: the agent is known to send a link for it (`remote-sign-in.ts`). Set on a status only. */
    remote?: true;
}

/** What a `terminal` method adds to the agent's own launch. Stays in the main process: the window sees only the `SignInMethod`. */
export interface TerminalLogin {
    args: string[];
    env: Record<string, string>;
    id: string;
    name: string;
}

/** `_meta` keys an agent uses to say that a method takes a secret (a key, a gateway): Neore relays none, so such a method is never offered. */
const SECRET_MARKER = /key|token|secret|password|gateway|credential/iu;
const MAX_SIGN_IN_METHODS = 8;
const MAX_METHOD_NAME = 80;

/**
 * The methods of the agent's `initialize` answer that can be offered: the agent signs in itself (`type` absent or `agent`) and the
 * method names no secret. A `terminal` method, a type this host does not know, and a malformed entry are left out. Ids are
 * unique and the list is capped, so an agent cannot fill the window.
 */
export const signInMethods = (authMethods: unknown): SignInMethod[] => {
    if (!Array.isArray(authMethods)) {
        return [];
    }

    const found: SignInMethod[] = [];

    for (const method of authMethods as unknown[]) {
        if (!isRecord(method) || typeof method.id !== "string" || method.id === "" || typeof method.name !== "string") {
            continue;
        }

        if (method.type !== undefined && method.type !== "agent") {
            continue;
        }

        // eslint-disable-next-line no-underscore-dangle -- `_meta` is the protocol's own extension field
        const meta = isRecord(method._meta) ? method._meta : {};

        if (Object.keys(meta).some((key) => SECRET_MARKER.test(key))) {
            continue;
        }

        const { id } = method;

        if (found.length < MAX_SIGN_IN_METHODS && found.every((known) => known.id !== id)) {
            found.push({ id, kind: "agent", name: cutText(method.name, MAX_METHOD_NAME) });
        }
    }

    return found;
};

const MAX_LOGIN_ARGS = 16;
const MAX_LOGIN_ARG_LENGTH = 256;
const MAX_LOGIN_ENV = 16;
const MAX_LOGIN_ENV_VALUE = 1024;
const ENV_NAME = /^[A-Z_a-z]\w{0,63}$/u;
/** Variables that load code into, or redirect, the program that runs: a login command has no business setting them. */
const LOADER_ENV = /^(?:BASH_ENV|DYLD_.*|ELECTRON_.*|ENV|HOME|LD_.*|NODE_.*|PATH|SHELL)$/u;

const HAS_NUL = /\0/u;

const loginArgs = (value: unknown): string[] | undefined => {
    if (value === undefined) {
        return [];
    }

    const sound = Array.isArray(value) && value.length <= MAX_LOGIN_ARGS && value.every((argument) => typeof argument === "string" && argument.length <= MAX_LOGIN_ARG_LENGTH && !HAS_NUL.test(argument));

    return sound ? (value as string[]) : undefined;
};

const loginEnv = (value: unknown): Record<string, string> | undefined => {
    if (value === undefined) {
        return {};
    }

    const entries = isRecord(value) ? Object.entries(value) : undefined;

    if (entries === undefined || entries.length > MAX_LOGIN_ENV) {
        return undefined;
    }

    const sound = entries.every(([name, text]) => ENV_NAME.test(name) && !LOADER_ENV.test(name) && typeof text === "string" && text.length <= MAX_LOGIN_ENV_VALUE && !HAS_NUL.test(text));

    return sound ? Object.fromEntries(entries as [string, string][]) : undefined;
};

/**
 * The `terminal` methods of the agent's `initialize` answer (only a connection that advertised `auth.terminal` is offered any):
 * the agent's own login command, which is the agent's launch plus the method's `args` and `env`. A method that names a secret, sets a
 * loader variable, or exceeds the bounds is left out whole, never cut: a cut argument is a different command. Ids are unique across
 * `agent` methods too.
 */
export const terminalLogins = (authMethods: unknown, taken: ReadonlySet<string> = new Set()): TerminalLogin[] => {
    if (!Array.isArray(authMethods)) {
        return [];
    }

    const found: TerminalLogin[] = [];

    for (const method of authMethods as unknown[]) {
        if (!isRecord(method) || method.type !== "terminal" || typeof method.id !== "string" || method.id === "" || typeof method.name !== "string") {
            continue;
        }

        // eslint-disable-next-line no-underscore-dangle -- `_meta` is the protocol's own extension field
        const meta = isRecord(method._meta) ? method._meta : {};
        const args = loginArgs(method.args);
        const env = loginEnv(method.env);
        const { id } = method;

        if (
            args !== undefined
            && env !== undefined
            && Object.keys(meta).every((key) => !SECRET_MARKER.test(key))
            && found.length < MAX_SIGN_IN_METHODS
            && !taken.has(id)
            && found.every((known) => known.id !== id)
        ) {
            found.push({ args, env, id, name: cutText(method.name, MAX_METHOD_NAME) });
        }
    }

    return found;
};

export interface Handshake {
    /** The agent's own `agentInfo.name`, which its display name (`agentName`, the title when it has one) does not replace: the table of methods another device may start is keyed by it. */
    agentId: string;
    agentName: string;
    agentVersion: string;
    /** What the agent offered to sign in with: its own `agent` methods (`signInMethods`, only when the connection offered `elicitationUrl`), then its `terminal` ones (`terminalLogins`, only for `authTerminal`). */
    authMethods: SignInMethod[];
    /** The agent advertised `agentCapabilities.auth.logout`: it can sign itself out. */
    canLogout: boolean;
    capabilities: AgentCapabilities;
    /** What the agent said about how its tools are confined (Neore's own agent on Windows), or "" when it said nothing. */
    confinement: string;
    /** The agent said it lists and stops its own background processes (`neore/processes`); only Neore's own agent, with its `s4b` arm on, does. */
    processControl: boolean;
    protocolVersion: number;
    /** The agent said it takes a message while a turn runs (`neore/steer`); only Neore's own agent, with its `s11` arm on, does. */
    steerControl: boolean;
    /** The commands behind the `terminal` entries of `authMethods`; empty unless the connection offered `authTerminal`. */
    terminalLogins: TerminalLogin[];
}

/** The agent's `neore/processes` note in the `_meta` of its answer: exactly `true`, and nothing else counts. */
export const processControlOf = (meta: unknown): boolean => isRecord(meta) && meta["neore/processes"] === true;

/** The agent's `neore/steer` note in the `_meta` of its answer: exactly `true`, and nothing else counts. */
export const steerControlOf = (meta: unknown): boolean => isRecord(meta) && meta["neore/steer"] === true;

/** The agent's `neore/confinement` note in the `_meta` of its answer: a short text, or "" when there is none or it is not text. */
export const confinementOf = (meta: unknown): string => {
    if (!isRecord(meta)) {
        return "";
    }

    const note = meta["neore/confinement"];

    return typeof note === "string" ? note.trim().slice(0, 600) : "";
};

/**
 * The handshake. What the client offers is `clientCapabilities` of `InitializeRequest` (ACP v1, SDK 2.8.0), and the elicitation part is one of:
 * - `elicitationUrl` (a connection opened to sign in, `sign-in.ts`, and no other): `elicitation: { url: {} }`, so an agent may ask this host to
 *   show a link. Without it an agent offers no method that needs one.
 * - `elicitationForm` (a coding-agent session, `session.ts`, and no other): `elicitation: { form: {} }`, so an agent may send `elicitation/create`
 *   with `mode: "form"` for this session while a turn runs (`question.ts`). It is answered `accept` with `content`, `decline` or `cancel`
 *   (`CreateElicitationResponse`), and withdrawn by the agent with `$/cancel_request`.
 * Neither is offered by a probe or an import.
 *
 * `authTerminal` (a connection opened to sign in, and only where this computer has a terminal to run the login in): `auth: { terminal: true }`,
 * so the agent lists the `terminal` methods that are its own login command.
 */
export const initialize = async (
    connection: JsonRpcConnection,
    appVersion: string,
    timeoutMs = STARTUP_TIMEOUT_MS,
    offers: { authTerminal?: boolean; elicitationForm?: boolean; elicitationUrl?: boolean; terminal?: boolean } = {},
): Promise<Handshake> => {
    const params: InitializeRequest = {
        clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: offers.terminal === true,
            ...(offers.authTerminal === true && { auth: { terminal: true } }),
            ...((offers.elicitationUrl === true || offers.elicitationForm === true) && {
                elicitation: { ...(offers.elicitationForm === true && { form: {} }), ...(offers.elicitationUrl === true && { url: {} }) },
            }),
        },
        clientInfo: { name: "neore-desktop", title: "Neore", version: appVersion },
        protocolVersion: PROTOCOL_VERSION,
    };
    const response = (await withTimeout(
        connection.request(METHOD.initialize, params),
        timeoutMs,
        "the agent did not answer the handshake",
    )) as Partial<InitializeResponse> | null;
    const version = response?.protocolVersion;

    if (typeof version !== "number") {
        throw new AgentVersionError("the agent did not report a protocol version");
    }

    // The agent answers with the version it will speak. Anything but ours means disconnecting (ACP, initialization).
    if (version < PROTOCOL_VERSION) {
        throw new AgentVersionError(`this agent is too old: it speaks ACP version ${String(version)}, Neore needs version ${String(PROTOCOL_VERSION)}`);
    }

    if (version > PROTOCOL_VERSION) {
        throw new AgentVersionError(`this agent is too new: it speaks ACP version ${String(version)}, Neore supports version ${String(PROTOCOL_VERSION)}`);
    }

    const info: { name?: unknown; title?: unknown; version?: unknown } = isRecord(response?.agentInfo) ? response.agentInfo : {};
    const capabilities: AgentCapabilities = isRecord(response?.agentCapabilities) ? response.agentCapabilities : {};
    // eslint-disable-next-line no-underscore-dangle -- `_meta` is the protocol's own extension field
    const meta: unknown = response?._meta;
    const agentMethods = offers.elicitationUrl === true ? signInMethods(response?.authMethods) : [];
    const logins = offers.authTerminal === true ? terminalLogins(response?.authMethods, new Set(agentMethods.map((method) => method.id))) : [];

    return {
        agentId: typeof info.name === "string" ? info.name : "",
        agentName: displayName(info),
        agentVersion: typeof info.version === "string" ? info.version : "",
        authMethods: [...agentMethods, ...logins.map(({ id, name }): SignInMethod => { return { id, kind: "terminal", name }; })],
        canLogout: isRecord(capabilities.auth) && isRecord(capabilities.auth.logout),
        capabilities,
        confinement: confinementOf(meta),
        processControl: processControlOf(meta),
        protocolVersion: version,
        steerControl: steerControlOf(meta),
        terminalLogins: logins,
    };
};

/**
 * Opens a session in `cwd`; `response` is the agent's whole answer, which carries the options it offers. `mcpServers` (here and in a load and a fork) are
 * the person's own servers (`connected-servers.ts`), never one a repository or the agent's configuration names. `meta` (here and in a load) is the request's `_meta`.
 */
export const openNewSession = async (
    connection: JsonRpcConnection,
    cwd: string,
    timeoutMs = STARTUP_TIMEOUT_MS,
    mcpServers: McpServer[] = [],
    meta?: Record<string, unknown>,
): Promise<{ response: Record<string, unknown>; sessionId: string }> => {
    const params: NewSessionRequest = { cwd, mcpServers, ...(meta !== undefined && { _meta: meta }) };

    try {
        const response = await withTimeout(connection.request(METHOD.newSession, params), timeoutMs, "the agent did not open a session");

        if (!isRecord(response) || typeof response.sessionId !== "string" || response.sessionId === "") {
            throw new Error("the agent did not return a session id");
        }

        return { response, sessionId: response.sessionId };
    } catch (error) {
        if (error instanceof RpcError && error.code === AUTH_REQUIRED) {
            throw new AgentSignedOutError("the agent needs you to sign in first. Sign in with the agent's own login command on this computer, then start the session again");
        }

        throw error;
    }
};

const SET_OPTION_TIMEOUT_MS = 10_000;

/** `session/set_config_option` for a list option: the answer carries every option with its new value. */
export const setConfigOption = async (
    connection: JsonRpcConnection,
    sessionId: string,
    configId: string,
    value: string,
    timeoutMs = SET_OPTION_TIMEOUT_MS,
    onLate?: (answer: unknown) => void,
): Promise<unknown> => {
    const params: SetSessionConfigOptionRequest = { configId, sessionId, value };

    return await withTimeout(connection.request(METHOD.setConfigOption, params), timeoutMs, "the agent did not answer", onLate);
};

/** `session/set_mode`, for an agent that offers modes only through the legacy state. */
export const setMode = async (
    connection: JsonRpcConnection,
    sessionId: string,
    modeId: string,
    timeoutMs = SET_OPTION_TIMEOUT_MS,
    onLate?: (answer: unknown) => void,
): Promise<unknown> => {
    const params: SetSessionModeRequest = { modeId, sessionId };

    return await withTimeout(connection.request(METHOD.setMode, params), timeoutMs, "the agent did not answer", onLate);
};

/**
 * `session/fork` (unstable in ACP v1): a new session that starts with the history of `sessionId`, which stays as it was.
 * Returns the new session's id. Call only when the agent advertised `sessionCapabilities.fork`.
 */
export const forkSession = async (
    connection: JsonRpcConnection,
    sessionId: string,
    cwd: string,
    mcpServers: McpServer[] = [],
    timeoutMs = FORK_TIMEOUT_MS,
): Promise<{ answer: Record<string, unknown>; sessionId: string }> => {
    const params: ForkSessionRequest = { cwd, mcpServers, sessionId };
    const response = await withTimeout(connection.request(METHOD.forkSession, params), timeoutMs, "the agent did not fork the session");

    if (!isRecord(response) || typeof response.sessionId !== "string" || response.sessionId === "") {
        throw new Error("the agent did not return a session id");
    }

    return { answer: response, sessionId: response.sessionId };
};

/**
 * `session/prompt`. With account guidance (`context`), its framed block goes first and the person's text second, as two content
 * blocks, so the guidance is never part of what the person typed. Without it the request is the one block it always was.
 */
export const promptParams = (sessionId: string, text: string, context?: string): PromptRequest => {
    if (context === undefined) {
        return { prompt: [{ text, type: "text" }], sessionId };
    }

    return { prompt: [{ text: frameContext(context), type: "text" }, { text, type: "text" }], sessionId };
};

/** A session the agent keeps, as `session/list` describes it. */
export interface NativeSession {
    cwd: string;
    sessionId: string;
    title: string;
    /** ISO 8601, when the agent said. */
    updatedAt: string;
}

const MAX_LIST_PAGES = 10;
const MAX_LISTED_SESSIONS = 200;
const LIST_TIMEOUT_MS = 30_000;

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * `session/list` for one folder, newest first. The agent may ignore the `cwd` filter, and the user approved this folder
 * only, so an entry for any other working directory is dropped here. Bounded: at most {@link MAX_LIST_PAGES} pages, and
 * {@link MAX_LISTED_SESSIONS} sessions. Call only when the agent advertised `sessionCapabilities.list`.
 */
export const listSessions = async (connection: JsonRpcConnection, cwd: string, timeoutMs = LIST_TIMEOUT_MS): Promise<NativeSession[]> => {
    const found: NativeSession[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_LIST_PAGES && found.length < MAX_LISTED_SESSIONS; page += 1) {
        const params: ListSessionsRequest = { cursor: cursor ?? null, cwd };
        // eslint-disable-next-line no-await-in-loop -- each page names the next
        const response = await withTimeout(connection.request(METHOD.listSessions, params), timeoutMs, "the agent did not list its sessions");

        if (!isRecord(response) || !Array.isArray(response.sessions)) {
            throw new Error("the agent did not return a list of sessions");
        }

        for (const entry of response.sessions as unknown[]) {
            if (isRecord(entry) && typeof entry.sessionId === "string" && entry.sessionId !== "" && textOf(entry.cwd) === cwd) {
                found.push({ cwd, sessionId: entry.sessionId, title: textOf(entry.title), updatedAt: textOf(entry.updatedAt) });
            }
        }

        cursor = typeof response.nextCursor === "string" && response.nextCursor !== "" ? response.nextCursor : undefined;

        if (cursor === undefined) {
            break;
        }
    }

    const time = (session: NativeSession): number => Date.parse(session.updatedAt) || 0;

    // `sort` on the list this call built: the desktop's tsconfig `lib` predates `toSorted`.
    // eslint-disable-next-line unicorn/no-array-sort
    return found.sort((a, b) => time(b) - time(a)).slice(0, MAX_LISTED_SESSIONS);
};

/**
 * `session/load`: the agent replays the session's history as `session/update` notifications, then answers. The caller
 * collects the notifications. Call only when the agent advertised `loadSession`. A replay is as long as the session: a
 * caller whose load may take long tells `watch` of each update, and is waited for as long as they come.
 */
export const loadSession = async (
    connection: JsonRpcConnection,
    sessionId: string,
    cwd: string,
    mcpServers: McpServer[] = [],
    watch = new LoadWatch(),
    meta?: Record<string, unknown>,
): Promise<unknown> => {
    const params: LoadSessionRequest = { cwd, mcpServers, sessionId, ...(meta !== undefined && { _meta: meta }) };

    try {
        return await watch.wait(connection.request(METHOD.loadSession, params));
    } catch (error) {
        if (error instanceof RpcError && error.code === AUTH_REQUIRED) {
            throw new AgentSignedOutError("the agent needs you to sign in first. Sign in with the agent's own login command on this computer, then import again");
        }

        // The agent will not resume the session on another provider's model: its own words are not kept, and no caller opens a fresh session for it.
        throw modelUnavailableOf(error) ?? error;
    }
};

/**
 * `authenticate`: the agent signs itself in with one of the methods it listed, which the caller took from `Handshake.authMethods`. It
 * answers when the login is over; a link to show comes meanwhile as `elicitation/create`. The wait is the caller's: a login takes
 * as long as the person takes.
 */
export const authenticate = async (connection: JsonRpcConnection, methodId: string): Promise<void> => {
    const params: AuthenticateRequest = { methodId };

    await connection.request(METHOD.authenticate, params);
};

/**
 * The link of an `elicitation/create` request, if it is a URL one the host can show: the mode is `url`, the link and its id are
 * text. A form, an unknown mode and a malformed request give `undefined`, and the host answers them `decline`: a form is a field
 * for a secret, and Neore carries none.
 */
export const urlElicitation = (params: unknown): { message: string; url: string } | undefined => {
    if (!isRecord(params) || params.mode !== "url" || typeof params.url !== "string" || typeof params.elicitationId !== "string") {
        return undefined;
    }

    return { message: typeof params.message === "string" ? params.message : "", url: params.url };
};

/** `logout`: the agent signs itself out of its own account. Call only when the handshake said `canLogout`. */
export const logout = async (connection: JsonRpcConnection, timeoutMs = STARTUP_TIMEOUT_MS): Promise<void> => {
    const params: LogoutRequest = {};

    await withTimeout(connection.request(METHOD.logout, params), timeoutMs, "the agent did not answer the sign-out");
};

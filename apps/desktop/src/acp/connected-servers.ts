/**
 * The person's MCP servers for a coding agent on this computer (`docs/agents/acp-mcp-proxy.md`): the ones they are signed in to on the site and
 * allowed for coding agents there. The sign-ins stay on the backend. The agent gets one local MCP server per allowed one:
 *
 *   agent <-stdio-> `neore-host mcp-bridge` <-loopback HTTP-> this file <-signed post-> backend (`acp/mcp-proxy.ts`) <-> the MCP server
 *
 * - The agent is given a program, an address on 127.0.0.1 and the PATH of a file with this session's secret. An agent may put its servers' settings on
 *   a command line, which other accounts of this computer can read, so the secret itself is never in them. It opens nothing but this session's servers,
 *   here, until the session ends.
 * - The backend says which tools need the person's word. Those are asked about like the agent's own requests (`ask`), in the device window and on the
 *   person's other devices, and the call goes out again with the fingerprint of the tool they were asked about.
 * - The list is the account's alone: never a server from a repository's or the agent's own configuration.
 */
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import path from "node:path";

import type { McpServer } from "@agentclientprotocol/sdk";

import { RpcFailure } from "./rpc-failure";
import type { SignedPostOptions } from "./signed-post";
import { isRecord, postSigned } from "./signed-post";

/** A question for the person about one call. `signal` ends the wait: the agent took the call back. */
export interface ServerCallQuestion {
    arguments: Record<string, unknown>;
    server: string;
    signal: AbortSignal;
    tool: string;
}

/** `secret`: the call holds a value the person set for the agent as a secret, which a question shows only masked. */
export type ServerCallAnswer = "allowed" | "declined" | "secret";

/** The session whose agent uses the servers. */
export interface ServerCaller {
    ask: (question: ServerCallQuestion) => Promise<ServerCallAnswer>;
    /** Whether a turn the person started runs: outside one no call is made, asked about or not. */
    isRunning: () => boolean;

    /**
     * The turn that runs, when the person's own words alone began what the agent does in it, and nothing of this call has to be kept from being sent unasked.
     * Undefined at any doubt: the backend then asks about every call that changes something, whatever the person set.
     */
    ownWordsTurnId: (input: Record<string, unknown>) => string | undefined;
}

export interface ConnectedServersOptions extends SignedPostOptions {
    appVersion: string;
    /** `DeviceCore.mcpBridgeProgram`: the program the agent starts for each server. */
    bridgeProgram: () => Promise<string>;
    /** This computer's id; undefined while it is not paired. */
    deviceId: () => string | undefined;
    /** Holds the sessions' secrets, each in a file of its own. Emptied at the first use of a run. */
    directory: string;
    /** `hosts/mcp` on the backend this build talks to. */
    endpoint: URL;
    log?: (message: string) => void;
    now?: () => number;
}

/** The backend's word on the list must not hold a start: the call that asked for it has a lease of tens of seconds. */
const SERVERS_TIMEOUT_MS = 6000;
const TOOLS_TIMEOUT_MS = 60_000;

/** The backend gives a tool 90 seconds, after connecting to its server. */
const CALL_TIMEOUT_MS = 150_000;

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_ANSWER_BYTES = 5 * 1024 * 1024;

/** Calls of one session that run or wait for the person. */
const MAX_OPEN_CALLS = 8;

/** A server's list is asked for once in this time, however often the agent asks: each time opens a connection to the server. */
const TOOLS_KEPT_MS = 30_000;

/** Connections of all agents together. */
const MAX_CONNECTIONS = 128;

/** The versions of the MCP this answers in; the newest is offered to a client that asks for another. */
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

/** The place of a server in its session's list, as the address names it. */
const SERVER_PLACE = /^\d{1,3}$/u;
const BEARER = /^Bearer /u;

const METHOD_NOT_FOUND = -32_601;
const INVALID_PARAMS = -32_602;
const INTERNAL_ERROR = -32_603;

/** What the agent is told, by the backend's code. Every other code is `UNREACHABLE`. */
const REASONS: Record<string, string> = {
    ended: "This chat's session has ended.",
    locked: "This chat is locked, so the server cannot be used from it.",
    not_allowed: "This chat may not use the server.",
    organization_cap: "The organization of this chat does not allow it.",
    rate_limited: "Too many requests to the person's servers. Wait a minute, then try again.",
    replayed: "The call was not sent again: it may already have run. Check before you repeat it.",
    server_failed: "The server did not answer, or refused the call. It may have run: check before you repeat it.",
    server_not_allowed: "The person does not allow this server for coding agents, or turned it off for this chat.",
    too_large: "The answer is too large. Ask for less.",
    unknown_session: "This chat is not saved yet. Try again in a moment.",
};
const UNREACHABLE = "Neore could not be reached. If this was a call, it may have run: check before you repeat it.";
const DECLINED = "The person did not allow this call.";
const REFUSED = "This tool is not available to you.";
const BETWEEN_TURNS = "No turn is running, so nothing was called. Wait for the person's next message.";
const HOLDS_SECRET = "The call holds a value the person set as a secret for you, so it was not sent. Leave it out.";

interface ListedServer {
    id: string;
    name: string;
}

interface OpenSession {
    caller: ServerCaller;
    calls: Map<number | string, AbortController>[];
    file: string;
    secret: Buffer;
    servers: ListedServer[];
    /** Each server's list as it was last asked for, by its place. */
    tools: Map<ListedServer, { asked: number; list: Promise<Record<string, unknown>> }>;
}

const isListedServer = (value: unknown): value is ListedServer => isRecord(value) && typeof value.id === "string" && typeof value.name === "string" && value.name !== "";

/**
 * The name the agent knows a server by. An agent prefixes its tools with it, and some take letters, digits, `-` and `_` only. `neore-` keeps it apart from
 * a server of the same name in the agent's own configuration.
 */
const agentName = (name: string, taken: ReadonlySet<string>): string => {
    const base = `neore-${name.toLowerCase().replaceAll(/[^\da-z]+/gu, "-").replaceAll(/^-|-$/gu, "").slice(0, 40) || "server"}`;
    let suffix = 1;

    while (taken.has(suffix === 1 ? base : `${base}-${String(suffix)}`)) {
        suffix += 1;
    }

    return suffix === 1 ? base : `${base}-${String(suffix)}`;
};

const readBody = async (request: IncomingMessage): Promise<unknown> => {
    const parts: Buffer[] = [];
    let size = 0;

    for await (const part of request) {
        size += (part as Buffer).length;

        if (size > MAX_BODY_BYTES) {
            throw new Error("the message is too large");
        }

        parts.push(part as Buffer);
    }

    return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
};

const toolError = (text: string): Record<string, unknown> => {
    return { content: [{ text, type: "text" }], isError: true };
};

const reasonOf = (body: Record<string, unknown>): string => {
    // The way out of a dead sign-in is the backend's own text.
    if (body.error === "signed_out" && typeof body.hint === "string") {
        return `${body.hint}, then try again.`;
    }

    return (typeof body.error === "string" ? REASONS[body.error] : undefined) ?? UNREACHABLE;
};

export class ConnectedServers {
    private readonly sessions = new Map<string, OpenSession>();

    private http: Promise<{ port: number; server: Server }> | undefined;

    private emptied: Promise<void> | undefined;

    public constructor(private readonly options: ConnectedServersOptions) {}

    /**
     * The servers to open or load the agent's session with, and what answers them until {@link close}. Empty when the person allowed none, when the
     * computer is not paired, or when anything here fails: a session never fails to start because of them.
     */
    public async open(sessionId: string, caller: ServerCaller): Promise<McpServer[]> {
        try {
            const servers = await this.listServers(sessionId);

            if (servers.length === 0) {
                return [];
            }

            const [command, { port }] = await Promise.all([this.options.bridgeProgram(), this.listen()]);
            const secret = randomBytes(32).toString("base64url");
            const file = path.join(this.options.directory, `${randomUUID()}.json`);

            this.emptied ??= rm(this.options.directory, { force: true, recursive: true });
            await this.emptied;
            await mkdir(this.options.directory, { mode: 0o700, recursive: true });
            await writeFile(file, JSON.stringify({ Authorization: `Bearer ${secret}` }), { flag: "wx", mode: 0o600 });

            this.sessions.set(sessionId, { caller, calls: servers.map(() => new Map()), file, secret: Buffer.from(secret), servers, tools: new Map() });

            const names = new Set<string>();

            return servers.map((server, index) => {
                const name = agentName(server.name, names);

                names.add(name);

                return {
                    args: ["mcp-bridge"],
                    command,
                    env: [
                        { name: "NEORE_MCP_BRIDGE_URL", value: `http://127.0.0.1:${String(port)}/${encodeURIComponent(sessionId)}/${String(index)}` },
                        { name: "NEORE_MCP_BRIDGE_HEADERS_FILE", value: file },
                    ],
                    name,
                };
            });
        } catch {
            this.options.log?.(`[neore-desktop] session ${sessionId} starts without the person's MCP servers`);

            return [];
        }
    }

    /** Ends what {@link open} gave: open calls are taken back, the secret opens nothing more and its file goes. */
    public close(sessionId: string): void {
        const session = this.sessions.get(sessionId);

        if (session === undefined) {
            return;
        }

        this.sessions.delete(sessionId);

        for (const calls of session.calls) {
            for (const call of calls.values()) {
                call.abort();
            }
        }

        // A file that stays opens nothing, and the next run empties the folder.
        // eslint-disable-next-line unicorn/prefer-await -- nothing waits for it
        rm(session.file, { force: true }).catch(() => {});
    }

    // ─── the backend ───────────────────────────────────────────────────────

    private async post(sessionId: string, fields: Record<string, unknown>, timeoutMs: number): Promise<{ body: Record<string, unknown>; status: number }> {
        const deviceId = this.options.deviceId();

        if (deviceId === undefined) {
            return { body: { error: "unknown_session" }, status: 403 };
        }

        const payload = JSON.stringify({ ...fields, check: "mcp", deviceId, issuedAt: (this.options.now ?? Date.now)(), kind: "turn", sessionId, v: 1 });
        const response = await postSigned(this.options, this.options.endpoint, payload, timeoutMs);
        const text = await response.text();
        const body: unknown = Buffer.byteLength(text) > MAX_ANSWER_BYTES ? null : JSON.parse(text);

        return { body: isRecord(body) ? body : {}, status: response.status };
    }

    private async listServers(sessionId: string): Promise<ListedServer[]> {
        const { body, status } = await this.post(sessionId, { request: "servers" }, SERVERS_TIMEOUT_MS);

        return status === 200 && Array.isArray(body.servers) ? body.servers.filter(isListedServer) : [];
    }

    private async listTools(sessionId: string, server: ListedServer): Promise<Record<string, unknown>> {
        const { body, status } = await this.post(sessionId, { request: "tools", server: server.id }, TOOLS_TIMEOUT_MS);

        if (status !== 200 || !Array.isArray(body.tools)) {
            throw new RpcFailure(INTERNAL_ERROR, reasonOf(body));
        }

        return { tools: body.tools };
    }

    // ─── the agent's side ──────────────────────────────────────────────────

    /** One server for the app's lifetime: a port that was let go could be taken by another program, which an agent would then give its secret to. */
    private async listen(): Promise<{ port: number; server: Server }> {
        this.http ??= new Promise((resolve, reject) => {
            const server = createServer((request, response) => {
                // eslint-disable-next-line unicorn/prefer-await -- a listener is not waited for
                this.answer(request, response, port()).catch(() => {
                    response.destroy();
                });
            });
            const port = (): number => {
                const address = server.address();

                return typeof address === "object" && address !== null ? address.port : 0;
            };

            // A call waits for the person: only reading the request has a deadline.
            server.timeout = 0;
            server.maxConnections = MAX_CONNECTIONS;
            // For good, not once: a later error (no file handles left) must not end the app.
            server.on("error", (error) => {
                this.options.log?.("[neore-desktop] the local MCP server had an error");
                reject(error);
            });
            server.listen(0, "127.0.0.1", () => {
                server.unref();
                resolve({ port: port(), server });
            });
        });

        try {
            return await this.http;
        } catch (error) {
            this.http = undefined;

            throw error;
        }
    }

    /** The session and the server a request may use: the address names them, the secret opens them. Anything a browser could send is refused. */
    private admit(request: IncomingMessage, port: number): { calls: Map<number | string, AbortController>; server: ListedServer; session: OpenSession; sessionId: string } | undefined {
        const [, encoded = "", index = "", ...rest] = (request.url ?? "").split("/");

        if (request.method !== "POST" || rest.length > 0 || request.headers.origin !== undefined || request.headers.host !== `127.0.0.1:${String(port)}` || !SERVER_PLACE.test(index)) {
            return undefined;
        }

        const sessionId = decodeURIComponent(encoded);
        const session = this.sessions.get(sessionId);
        const given = Buffer.from((request.headers.authorization ?? "").replace(BEARER, ""));
        const calls = session?.calls[Number(index)];
        const server = session?.servers[Number(index)];

        return session !== undefined && calls !== undefined && server !== undefined && given.length === session.secret.length && timingSafeEqual(given, session.secret)
            ? { calls, server, session, sessionId }
            : undefined;
    }

    private async answer(request: IncomingMessage, response: ServerResponse, port: number): Promise<void> {
        const admitted = this.admit(request, port);

        if (admitted === undefined) {
            response.writeHead(404).end();

            return;
        }

        const message = await readBody(request);

        if (!isRecord(message) || typeof message.method !== "string") {
            response.writeHead(400).end();

            return;
        }

        const { id, method } = message;
        const params = isRecord(message.params) ? message.params : {};

        if (typeof id !== "string" && typeof id !== "number") {
            if (method === "notifications/cancelled" && (typeof params.requestId === "string" || typeof params.requestId === "number")) {
                admitted.calls.get(params.requestId)?.abort();
            }

            response.writeHead(202).end();

            return;
        }

        const gone = new AbortController();

        response.once("close", () => {
            gone.abort();
        });

        let reply: Record<string, unknown>;

        try {
            reply = { result: await this.result(admitted, method, params, id, gone.signal) };
        } catch (error) {
            // Only this file's own words: a network error can name the address.
            reply = { error: error instanceof RpcFailure ? { code: error.code, message: error.message } : { code: INTERNAL_ERROR, message: UNREACHABLE } };
        }

        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, jsonrpc: "2.0", ...reply }));
    }

    private async result(
        { calls, server, session, sessionId }: NonNullable<ReturnType<ConnectedServers["admit"]>>,
        method: string,
        params: Record<string, unknown>,
        id: number | string,
        gone: AbortSignal,
    ): Promise<Record<string, unknown>> {
        switch (method) {
            case "initialize": {
                const asked = PROTOCOL_VERSIONS.find((version) => version === params.protocolVersion);

                return {
                    capabilities: { tools: {} },
                    protocolVersion: asked ?? PROTOCOL_VERSIONS[0],
                    serverInfo: { name: server.name, version: this.options.appVersion },
                };
            }
            case "ping": {
                return {};
            }
            case "tools/call": {
                if (typeof params.name !== "string" || (params.arguments !== undefined && !isRecord(params.arguments))) {
                    throw new RpcFailure(INVALID_PARAMS, "a call needs a tool's name and an object of arguments");
                }

                if (!session.caller.isRunning()) {
                    return toolError(BETWEEN_TURNS);
                }

                if (calls.has(id) || [...session.calls].reduce((open, one) => open + one.size, 0) >= MAX_OPEN_CALLS) {
                    return toolError("Too many calls at once. Wait for one to end.");
                }

                const taken = new AbortController();

                calls.set(id, taken);

                try {
                    return await this.call(session, sessionId, server, { arguments: params.arguments ?? {}, tool: params.name }, AbortSignal.any([taken.signal, gone]));
                } catch {
                    return toolError(UNREACHABLE);
                } finally {
                    calls.delete(id);
                }
            }
            case "tools/list": {
                const known = session.tools.get(server);
                const now = (this.options.now ?? Date.now)();

                if (known !== undefined && now - known.asked < TOOLS_KEPT_MS) {
                    return await known.list;
                }

                const list = this.listTools(sessionId, server);

                session.tools.set(server, { asked: now, list });

                try {
                    return await list;
                } catch (error) {
                    // Only an answer is kept: a server that was away is asked again.
                    session.tools.delete(server);

                    throw error;
                }
            }
            default: {
                throw new RpcFailure(METHOD_NOT_FOUND, "method not found");
            }
        }
    }

    /** One call: sent, asked about when the backend says so, and sent again with what the person was asked. A tool that changed meanwhile is asked about once more. */
    private async call(
        session: OpenSession,
        sessionId: string,
        server: ListedServer,
        call: { arguments: Record<string, unknown>; tool: string },
        signal: AbortSignal,
    ): Promise<Record<string, unknown>> {
        let approved: string | undefined;

        for (let round = 0; round < 3 && !signal.aborted; round += 1) {
            // eslint-disable-next-line no-await-in-loop -- each round answers the one before
            const { body, status } = await this.post(
                sessionId,
                {
                    ...call,
                    // One that is undefined is left out of the post.
                    approved,
                    nonce: randomUUID(),
                    ownWordsTurnId: session.caller.ownWordsTurnId(call.arguments),
                    request: "call",
                    server: server.id,
                },
                CALL_TIMEOUT_MS,
            );

            if (status !== 200) {
                return toolError(reasonOf(body));
            }

            if (body.outcome === "ran" && isRecord(body.result)) {
                return body.result;
            }

            if (body.outcome !== "ask" || typeof body.fingerprint !== "string") {
                return toolError(REFUSED);
            }

            // eslint-disable-next-line no-await-in-loop -- the person answers one question at a time
            const answer = await session.caller.ask({ ...call, server: server.name, signal });

            if (answer !== "allowed" || signal.aborted) {
                return toolError(answer === "secret" ? HOLDS_SECRET : DECLINED);
            }

            approved = body.fingerprint;
        }

        return toolError(DECLINED);
    }
}

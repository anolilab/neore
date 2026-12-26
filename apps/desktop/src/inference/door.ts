/**
 * The loopback address through which a registered server is used. Whoever connects gets the server's answers and never its
 * address or key. Each door leads to what its owner names and nowhere else: no request can say where it wants to go.
 *
 * Two kinds of guest, told apart by {@link DoorOptions.origin}:
 * - Neore's own page (`origin` set): only requests that carry the site's origin, which a browser sets and a page cannot fake.
 *   It is told of a wait inside the stream, before the answer starts.
 * - A coding agent (no `origin`): any request with an `Origin` is a web page's, and refused.
 *
 * Both must name the door by its loopback address: a page that points its own domain at 127.0.0.1 sends that domain as the host.
 * A door asks for no key, so another program of this account can use it. That is the price of an agent holding no credential.
 */
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import type { LocalRefusal } from "@neore/ai/models";
import { localRefusalOf } from "@neore/ai/models";

import type { ServerEndpoint } from "./client";
import { lanRequest, readText, rootOf } from "./client";
import type { FailureCause, RequestEntry } from "./log";
import type { Priority } from "./queue";
import { MAX_WAITING } from "./queue";
import { NoServerError, QueueFullError, WaitExpiredError } from "./refusals";
import type { Dispatched, Router, Wait } from "./router";
import type { UsageReader } from "./usage";
import { createUsageReader } from "./usage";
import { guarded } from "../guarded";

/** A chat with several photos stays far below this. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** Requests one door holds at once, all servers together: each may carry {@link MAX_BODY_BYTES}. */
const MAX_GUESTS = 96;
/** How often a waiting page is told again, so it knows the wait is alive. */
const WAIT_BEAT_MS = 10_000;
/** An agent's client gives up on a request that stays silent for minutes: from here on it is sent an empty comment at each beat. */
const SILENT_MS = 20_000;

/**
 * What an agent is told of a server that did not take or finish its request. Its client sends again after a 5xx, and that is
 * not its to decide: the wait was the retry, and a request that broke off may have run.
 */
const NOT_AGAIN = 424;
const LOOPBACK = "127.0.0.1";

/** How long a question that runs no prompt may take. */
const QUESTION_TIMEOUT_MS = 15_000;

/** What runs a prompt: these take a place in the server's line and are logged. */
const PROMPT_ROUTES: ReadonlySet<string> = new Set(["POST /v1/chat/completions", "POST /v1/completions", "POST /v1/messages", "POST /v1/responses"]);
/** What a server says about its models, answered beside the line. Nothing here can load, download or delete one. */
const QUESTION_ROUTES: ReadonlySet<string> = new Set([
    "GET /api/v0/models",
    "GET /props",
    "GET /v1/models",
    "POST /api/show",
    "POST /v1/messages/count_tokens",
]);

/** The coding agent session a request belongs to (`links.ts`). */
export interface AgentCaller {
    /** The one model it is linked to: an agent asks for others too, as for a title, and the server has only its own. */
    model: string;
    /** Why a request got no whole answer. Not told of one the server refused itself. */
    onEnd: (cause: FailureCause) => void;
    /** Whether a request of it waits for the server. */
    onWait: (isWaiting: boolean) => void;
    /** Why nothing more is sent for it in this turn. */
    refusal: () => string | undefined;
}

/** Where a request goes, or `undefined` for an address the door does not know. */
export interface Target {
    /** Set at the agents' door. */
    agent?: AgentCaller;
    /** The rest of the address: `/v1/chat/completions` or `/props`. */
    path: string;
    priority: Priority;
    serverId: string;
}

export interface DoorOptions {
    endpointOf: (serverId: string) => ServerEndpoint | undefined;
    log: (entry: RequestEntry) => void;
    now?: () => number;
    /** The one site whose pages may enter; without it no page may. */
    origin?: string;
    router: Router;
    /** How long an agent hears nothing before it is sent an empty comment, and between two. */
    silentMs?: number;
    targetOf: (pathname: string) => Target | undefined;
}

interface Guest {
    body: Buffer | undefined;
    headers: Record<string, string>;
    method: string;
    response: ServerResponse;
    target: Target;
}

type Failure = { cause: FailureCause; message: string; status: number };

const failureOf = (error: unknown, hasLeft: boolean): Failure => {
    const message = error instanceof Error ? error.message : String(error);

    if (hasLeft) {
        return { cause: "cancelled", message, status: 499 };
    }

    if (error instanceof QueueFullError) {
        return { cause: "line-full", message, status: 429 };
    }

    if (error instanceof WaitExpiredError) {
        return { cause: error.isServerDown ? "unreachable" : "wait-expired", message, status: 503 };
    }

    if (error instanceof NoServerError) {
        return { cause: "unreachable", message, status: 503 };
    }

    // Never the error's own text: Node writes the address into some.
    return { cause: "dropped", message: "the server broke off before its answer was complete", status: 502 };
};

/** Headers a guest's request keeps. Its own credentials and cookies are not the server's business. */
const KEPT_REQUEST_HEADERS = ["accept", "anthropic-beta", "anthropic-version", "content-type"];
const KEPT_RESPONSE_HEADERS = ["content-type", "retry-after"];

const pick = (headers: IncomingMessage["headers"], names: ReadonlyArray<string>): Record<string, string> =>
    Object.fromEntries(
        names.flatMap((name) => {
            const value = headers[name];

            return typeof value === "string" ? [[name, value]] : [];
        }),
    );

const readBody = async (request: IncomingMessage): Promise<Buffer | undefined> => {
    const chunks: Buffer[] = [];
    let size = 0;

    for await (const chunk of request) {
        size += (chunk as Buffer).length;

        if (size > MAX_BODY_BYTES) {
            throw new Error("the request is too large");
        }

        chunks.push(chunk as Buffer);
    }

    return size === 0 ? undefined : Buffer.concat(chunks);
};

const errorBody = (message: string, cause?: FailureCause | LocalRefusal): string =>
    // `error.message` is where every client of these APIs looks; `cause` is for Neore's own page.
    JSON.stringify({ error: { ...(cause !== undefined && { cause }), message, type: "neore_gateway_error" } });

/** An empty comment, which every reader of such a stream skips. */
const sayNothing = (response: ServerResponse): void => {
    if (!response.headersSent) {
        response.writeHead(200, { "cache-control": "no-store", "content-type": "text/event-stream" });
    }

    response.write(": waiting\n\n");
};

interface Refusal {
    agent: AgentCaller | undefined;
    error: unknown;
    hasLeft: boolean;
    /** All that was sent, if anything, is a stream with word of the wait: the reason can follow in it. */
    isTold: boolean;
    response: ServerResponse;
}

/** Tells the guest why there is no answer, or no whole one, and says the cause. */
const refuse = ({ agent, error, hasLeft, isTold, response }: Refusal): FailureCause => {
    const { cause, message: reason, status } = failureOf(error, hasLeft);

    agent?.onEnd(cause);

    // An agent repeats what it is told in its reply, which leaves this computer: never the server's name.
    const message = errorBody(agent?.refusal() ?? reason, cause);

    if (isTold && response.headersSent) {
        response.end(`data: ${message}\n\n`);
    } else if (response.headersSent) {
        // An answer that breaks off must look like one: a clean end would pass for a whole reply.
        response.destroy();
    } else {
        response.writeHead(agent && status >= 500 ? NOT_AGAIN : status, { "content-type": "application/json" }).end(message);
    }

    return cause;
};

/** Whether the guest reads the answer as it comes, and the body, for an agent with its one model in it. */
const readPrompt = (body: Buffer | undefined, model: string | undefined): { body: Buffer | undefined; isStream: boolean } => {
    try {
        const parsed = JSON.parse(body?.toString("utf8") ?? "") as { model?: unknown; stream?: unknown };
        const isAsAsked = model === undefined || parsed.model === model;

        return { body: isAsAsked ? body : Buffer.from(JSON.stringify({ ...parsed, model })), isStream: parsed.stream === true };
    } catch {
        // No JSON: the server says what is wrong with it.
        return { body, isStream: false };
    }
};

/** A request line can hold what is no path (`//`): that is an address no door has. */
const pathOf = (url: string | undefined): string | undefined => {
    try {
        return new URL(url ?? "/", `http://${LOOPBACK}`).pathname;
    } catch {
        return undefined;
    }
};

const messageIn = (text: string): string | undefined => {
    try {
        const { error } = JSON.parse(text) as { error?: string | { message?: unknown } };
        const message = typeof error === "string" ? error : error?.message;

        return typeof message === "string" ? message : undefined;
    } catch {
        return undefined;
    }
};

export class Door {
    readonly #options: DoorOptions;

    /** Requests being read or answered. */
    #guests = 0;

    #server: Server | undefined;

    public constructor(options: DoorOptions) {
        this.#options = options;
    }

    public get port(): number | undefined {
        return (this.#server?.address() as AddressInfo | null | undefined)?.port;
    }

    /** Opens on `port`, or on a free one when that is taken or none is named. */
    public async open(port = 0): Promise<number> {
        const server = createServer(
            guarded(
                async (request: IncomingMessage, response: ServerResponse) => {
                    await this.#serve(request, response);
                },
                (_error, _request, response) => {
                    response.destroy();
                },
            ),
        );
        const listen = async (wanted: number): Promise<void> => {
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(wanted, LOOPBACK, () => {
                    server.off("error", reject);
                    resolve();
                });
            });
        };

        // Only a prompt being answered may take long, and its connection is never idle by Node's measure of a request.
        server.requestTimeout = 0;
        // Known before it listens, so a door closed while it opens stays closed.
        this.#server = server;

        try {
            await listen(port);
        } catch {
            await listen(0);
        }

        if (this.#server !== server) {
            server.close();

            throw new Error("the address was closed while it opened");
        }

        return (server.address() as AddressInfo).port;
    }

    /** Ends every request under way with it. */
    public close(): void {
        const server = this.#server;

        this.#server = undefined;

        // One that is still opening is closed by `open`, once it listens: closed now, it would never say that it opened.
        if (server?.listening) {
            server.closeAllConnections();
            server.close();
        }
    }

    #isWelcome({ headers }: IncomingMessage): boolean {
        const { origin } = this.#options;
        const host = headers.host ?? "";
        const isLoopback = host === `${LOOPBACK}:${String(this.port)}` || host === `localhost:${String(this.port)}`;

        return isLoopback && headers.origin === origin;
    }

    async #serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const { origin, targetOf } = this.#options;

        if (!this.#isWelcome(request)) {
            response.writeHead(403, { "content-type": "application/json" }).end(errorBody("this address is for Neore on this computer only"));

            return;
        }

        if (origin !== undefined) {
            response.setHeader("access-control-allow-origin", origin);
            response.setHeader("vary", "origin");
        }

        if (request.method === "OPTIONS") {
            // Chromium asks before a public page may reach this computer.
            response
                .writeHead(204, {
                    "access-control-allow-headers": "accept, content-type",
                    "access-control-allow-methods": "GET, POST",
                    "access-control-allow-private-network": "true",
                    "access-control-max-age": "600",
                })
                .end();

            return;
        }

        const pathname = pathOf(request.url);
        const target = pathname === undefined ? undefined : targetOf(pathname);
        const method = request.method ?? "GET";
        const route = `${method} ${target?.path ?? ""}`;

        if (target === undefined || (!PROMPT_ROUTES.has(route) && !QUESTION_ROUTES.has(route))) {
            response.writeHead(404, { "content-type": "application/json" }).end(errorBody("not found"));

            return;
        }

        // Before the body is read: a request that cannot even wait should not fill this process with its images.
        if (this.#guests >= MAX_GUESTS || (PROMPT_ROUTES.has(route) && this.#options.router.lineOf(target.serverId).waiting >= MAX_WAITING)) {
            response.writeHead(429, { "content-type": "application/json" }).end(errorBody("too many requests are waiting already", "line-full"));

            return;
        }

        this.#guests += 1;

        try {
            const guest: Guest = { body: await readBody(request), headers: pick(request.headers, KEPT_REQUEST_HEADERS), method, response, target };

            await (PROMPT_ROUTES.has(route) ? this.#prompt(guest) : this.#question(guest));
        } catch (error) {
            if (!response.headersSent) {
                response.writeHead(400, { "content-type": "application/json" });
            }

            response.end(errorBody((error as Error).message));
        } finally {
            this.#guests -= 1;
        }
    }

    /** A question about the server's models: straight to the server, whatever waits in its line. */
    async #question({ body, headers, method, response, target }: Guest): Promise<void> {
        const endpoint = this.#options.endpointOf(target.serverId);

        try {
            if (endpoint === undefined) {
                throw new NoServerError();
            }

            const url = target.path.startsWith("/v1/") ? `${endpoint.baseUrl}${target.path.slice("/v1".length)}` : `${rootOf(endpoint.baseUrl)}${target.path}`;
            const answer = await lanRequest(endpoint, url, { body, headers, method, signal: AbortSignal.timeout(QUESTION_TIMEOUT_MS) });
            const text = await readText(answer);

            response.writeHead(answer.statusCode ?? 502, pick(answer.headers, KEPT_RESPONSE_HEADERS)).end(text);
        } catch {
            // Never the error's own text: Node writes the address into it.
            response.writeHead(503, { "content-type": "application/json" }).end(errorBody("the server could not be asked", "unreachable"));
        }
    }

    async #prompt({ body: asked, headers, method, response, target }: Guest): Promise<void> {
        const { log, now = Date.now, origin, router, silentMs = SILENT_MS } = this.#options;
        const { agent } = target;
        const refusal = agent?.refusal();

        if (refusal !== undefined) {
            response.writeHead(NOT_AGAIN, { "content-type": "application/json" }).end(errorBody(refusal));

            return;
        }

        const { body, isStream } = readPrompt(asked, agent?.model);
        const askedAt = now();
        const gone = new AbortController();
        // A page that reads a stream can be told of a wait in it; one that waits for a whole answer (a title) just waits. An agent gets
        // the server's own status and headers, once they are known.
        const isTold = isStream && origin !== undefined && target.path === "/v1/chat/completions";
        const waiting: { beat?: ReturnType<typeof setInterval>; last?: Wait } = {};
        const silence = agent && isStream ? setInterval(sayNothing, silentMs, response) : undefined;
        const usage = createUsageReader();
        const entry: RequestEntry = { at: askedAt, durationMs: 0, serverId: target.serverId, source: target.priority, waitedMs: 0 };
        const tell = (): void => {
            if (!response.headersSent) {
                response.writeHead(200, { "cache-control": "no-store", "content-type": "text/event-stream" });
            }

            response.write(`data: ${JSON.stringify({ neoreWait: waiting.last })}\n\n`);
        };
        const endWait = (): void => {
            clearInterval(waiting.beat);

            if (waiting.last !== undefined) {
                waiting.last = undefined;
                agent?.onWait(false);

                if (isTold && !response.destroyed) {
                    response.write('data: {"neoreWait":{"over":true}}\n\n');
                }
            }
        };

        response.once("close", () => {
            // Closed before the end was written: nobody reads the answer any more, so the server may stop.
            if (!response.writableEnded) {
                gone.abort();
            }
        });

        try {
            const sent = await router.dispatch({
                body,
                headers,
                method,
                onWait: (wait) => {
                    if (waiting.last === undefined) {
                        agent?.onWait(true);
                    }

                    waiting.last = wait;

                    if (isTold) {
                        tell();
                        waiting.beat ??= setInterval(tell, WAIT_BEAT_MS);
                    }
                },
                path: target.path.slice("/v1".length),
                priority: target.priority,
                serverId: target.serverId,
                signal: gone.signal,
            });

            endWait();
            clearInterval(silence);
            entry.waitedMs = sent.sentAt - askedAt;
            Object.assign(entry, sent.fallbackId !== undefined && { fallbackId: sent.fallbackId }, sent.model !== undefined && { model: sent.model });

            try {
                await this.#answer(sent, response, usage, (part) => Object.assign(entry, part));
            } finally {
                sent.leave();
            }
        } catch (error) {
            endWait();
            clearInterval(silence);

            entry.cause = refuse({ agent, error, hasLeft: gone.signal.aborted, isTold: isTold || (agent !== undefined && entry.status === undefined), response });
        }

        entry.durationMs = now() - askedAt - entry.waitedMs;
        log({ ...entry, ...usage.counts() });
    }

    /** Hands the server's answer on as it comes, noting its first bytes, its counts and why it failed. */
    async #answer(
        { response: answer, sentAt }: Dispatched,
        response: ServerResponse,
        usage: UsageReader,
        note: (part: Partial<RequestEntry>) => void,
    ): Promise<void> {
        const { now = Date.now } = this.#options;
        const status = answer.statusCode ?? 502;

        note({ status });

        if (status >= 400) {
            const text = await readText(answer);
            const message = messageIn(text) ?? `the server answered HTTP ${String(status)}`;

            const cause = localRefusalOf(status, message) ?? "unknown";

            note({ cause });

            if (response.headersSent) {
                response.end(`data: ${errorBody(message, cause)}\n\n`);
            } else {
                response.writeHead(status, pick(answer.headers, KEPT_RESPONSE_HEADERS)).end(text);
            }

            return;
        }

        if (!response.headersSent) {
            response.writeHead(status, pick(answer.headers, KEPT_RESPONSE_HEADERS));
        }

        let isFirst = true;

        for await (const chunk of answer) {
            if (isFirst) {
                isFirst = false;
                note({ ttftMs: now() - sentAt });
            }

            usage.push(chunk as Buffer);

            // A slow reader slows the server down instead of filling this process.
            if (!response.write(chunk)) {
                await new Promise<void>((resolve) => {
                    response.once("drain", resolve);
                    response.once("close", resolve);
                });
            }
        }

        response.end();

        if (usage.counts().completionTokens === 0) {
            note({ cause: "empty" });
        }
    }
}

/** `/s/<server>/v1/…` for a chat, `/b/<server>/v1/…` for a small job behind one: the page's door leads to any server offered to chats. */
const PAGE_PATH = /^\/([bs])\/([\da-f-]{36})(\/.+)$/u;

export const pageTargetOf = (pathname: string): Target | undefined => {
    const [, use, serverId, path] = PAGE_PATH.exec(pathname) ?? [];

    return serverId !== undefined && path !== undefined ? { path, priority: use === "b" ? "background" : "chat", serverId } : undefined;
};

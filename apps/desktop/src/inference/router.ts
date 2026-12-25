/**
 * Sends a request to a registered server: waits for a free place, falls back to a second server while the first is down, and
 * waits for either to come back, all within one bound.
 *
 * A request goes out again only when it is certain that no server took it: no connection was made, or the server answered that
 * it is not ready (503, as while it loads a model). After that it is the server's: a second send could run a prompt, and the
 * tools it leads to, twice. A server that is not ready is up, so the request waits for it and does not go to the fallback.
 */
import type { IncomingMessage } from "node:http";

import { servesModel } from "@neore/ai/models";

import type { ServerEndpoint } from "./client";
import { lanRequest, UnreachableError } from "./client";
import type { ServerProbe } from "./probe";
import type { Leave, Priority } from "./queue";
import { ServerQueue, WAIT_BOUND_MS } from "./queue";
import { NoServerError, WaitExpiredError } from "./refusals";

/** How often a request that waits for its server tries again. */
const RETRY_MS = 5000;
/** How long a server that could not be reached is passed over for its fallback without another try. */
const DOWN_MS = 15_000;
const NOT_READY = 503;

/** What the router needs of the registry. */
export interface Servers {
    endpointOf: (id: string) => ServerEndpoint | undefined;
    fallbackOf: (id: string) => string | undefined;
    limitOf: (id: string) => number;
    nameOf: (id: string) => string | undefined;
    probeOf: (id: string) => Promise<ServerProbe | undefined>;
}

/** What a request waits for: its place in the line, or a server that is down. */
export type Wait = { position: number } | { serverDown: string };

export interface Dispatch {
    body?: Buffer;
    headers: Record<string, string>;
    method: string;
    onWait?: (wait: Wait) => void;
    /** Below the server's base URL: `/chat/completions`. */
    path: string;
    priority: Priority;
    serverId: string;
    signal?: AbortSignal;
}

export interface Dispatched {
    /** Set when another server than the one asked for answered. */
    fallbackId?: string;
    /** Gives the server's place back: once the answer is read, or given up. */
    leave: Leave;
    /** The model the answering server was asked for. */
    model?: string;
    response: IncomingMessage;
    /** When the request that was answered went out, by {@link RouterOptions.now}. */
    sentAt: number;
}

export interface RouterOptions {
    now?: () => number;
    send?: typeof lanRequest;
    servers: Servers;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    waitBoundMs?: number;
}

const sleepFor = async (ms: number, signal?: AbortSignal): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            // eslint-disable-next-line prefer-promise-reject-errors -- the abort's own reason
            reject(signal?.reason as Error);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);

        signal?.addEventListener("abort", onAbort, { once: true });
    });
};

interface NamedModel {
    body: { model?: unknown };
    model: string;
}

const modelOf = (body: Buffer | undefined): NamedModel | undefined => {
    try {
        const parsed = JSON.parse(body?.toString("utf8") ?? "") as { model?: unknown } | null;

        return typeof parsed?.model === "string" ? { body: parsed, model: parsed.model } : undefined;
    } catch {
        return undefined;
    }
};

export class Router {
    readonly #downUntil = new Map<string, number>();

    readonly #now: () => number;

    readonly #options: RouterOptions;

    readonly #queues = new Map<string, ServerQueue>();

    public constructor(options: RouterOptions) {
        this.#options = options;
        this.#now = options.now ?? Date.now;
    }

    /** How busy this app keeps a server: what runs, and what waits for a place. */
    public lineOf(id: string): { active: number; waiting: number } {
        const queue = this.#queues.get(id);

        return { active: queue?.active ?? 0, waiting: queue?.waiting ?? 0 };
    }

    /** A server's limit may have changed: requests that wait now need not wait for the next one to come. */
    public applyLimits(): void {
        for (const [id, queue] of this.#queues) {
            queue.setLimit(this.#options.servers.limitOf(id));
        }
    }

    public async dispatch(request: Dispatch): Promise<Dispatched> {
        const { onWait, serverId, signal } = request;
        const { servers, sleep = sleepFor, waitBoundMs = WAIT_BOUND_MS } = this.#options;
        const deadline = this.#now() + waitBoundMs;

        /* eslint-disable no-await-in-loop -- one try after the other, each only when the one before reached no server */
        for (;;) {
            const name = servers.nameOf(serverId);

            if (name === undefined) {
                throw new NoServerError();
            }

            const fallbackId = servers.fallbackOf(serverId);
            const isPassedOver = fallbackId !== undefined && this.#isPassedOver(serverId);
            const first = isPassedOver ? "down" : await this.#tryServer(serverId, request, deadline);
            const answer = first === "down" && fallbackId !== undefined ? await this.#tryServer(fallbackId, request, deadline) : first;

            if (typeof answer === "object") {
                return answer;
            }

            if (this.#now() + RETRY_MS >= deadline) {
                throw new WaitExpiredError(`${name} did not come back`, true);
            }

            onWait?.({ serverDown: name });
            await sleep(RETRY_MS, signal);
        }
        /* eslint-enable no-await-in-loop */
    }

    #isPassedOver(id: string): boolean {
        return this.#now() < (this.#downUntil.get(id) ?? 0);
    }

    #queueOf(id: string): ServerQueue {
        const limit = this.#options.servers.limitOf(id);
        const queue = this.#queues.get(id) ?? new ServerQueue(limit, this.#now);

        queue.setLimit(limit);
        this.#queues.set(id, queue);

        return queue;
    }

    /** The server's answer, or why it took nothing: it is `down`, or up and `not-ready`. */
    async #tryServer(id: string, request: Dispatch, deadline: number): Promise<"down" | "not-ready" | Dispatched> {
        const { body, headers, method, onWait, path, priority, serverId, signal } = request;
        const { send = lanRequest, servers } = this.#options;
        const leave = await this.#queueOf(id).enter({
            onPosition: (position) => onWait?.({ position }),
            priority,
            signal,
            waitMs: Math.max(0, deadline - this.#now()),
        });

        try {
            // Read after the wait: the server may have been changed or removed meanwhile.
            const endpoint = servers.endpointOf(id);

            if (endpoint === undefined) {
                if (id === serverId) {
                    throw new NoServerError();
                }

                leave();

                return "down";
            }

            const named = modelOf(body);
            const model = named && (id === serverId ? named.model : await this.#modelOn(id, named.model));
            const isRenamed = named !== undefined && model !== named.model;
            const sentAt = this.#now();
            const response = await send(endpoint, `${endpoint.baseUrl}${path}`, {
                body: isRenamed ? Buffer.from(JSON.stringify({ ...named.body, model })) : body,
                headers,
                method,
                signal,
            });

            if (response.statusCode === NOT_READY) {
                response.resume();
                leave();

                return "not-ready";
            }

            this.#downUntil.delete(id);

            return { ...(id !== serverId && { fallbackId: id }), leave, ...(model !== undefined && { model }), response, sentAt };
        } catch (error) {
            leave();

            if (!(error instanceof UnreachableError)) {
                throw error;
            }

            this.#downUntil.set(id, this.#now() + DOWN_MS);

            return "down";
        }
    }

    /** The model to ask a fallback for: the same one when it serves it, else one it has in memory, else its first. */
    async #modelOn(id: string, wanted: string): Promise<string> {
        const probe = await this.#options.servers.probeOf(id);
        const models = probe?.models ?? [];

        if (
            servesModel(
                models.map((model) => model.id),
                wanted,
            )
        ) {
            return wanted;
        }

        return (models.find((model) => model.loaded) ?? models[0])?.id ?? wanted;
    }
}

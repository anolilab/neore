/**
 * Requests to a registered inference server, from this computer and to private addresses only (`address.ts`). A redirect is never
 * followed: it could name any address, and would carry the key there. Each request opens its own connection, so "the server was
 * never reached" is a fact a caller can act on: only such a request may go to another server or be sent again.
 */
import type { IncomingMessage } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

import { isLiteralOutsideLan, lanLookup, NOT_LAN, NOT_LAN_MESSAGE } from "./address";

export interface ServerEndpoint {
    /** Ends in the API's path, `/v1` for most servers. */
    baseUrl: string;
    key?: string;
}

/** The connection could not be made: no byte of the request reached a server. */
export class UnreachableError extends Error {
    public readonly code: string | undefined;

    public constructor(cause: unknown) {
        super(cause instanceof Error ? cause.message : String(cause));
        this.name = "UnreachableError";
        this.code = (cause as NodeJS.ErrnoException | undefined)?.code;
    }
}

export interface RequestOptions {
    body?: Buffer | string;
    /** How long the connection may take. */
    connectTimeoutMs?: number;
    headers?: Record<string, string>;
    method?: string;
    signal?: AbortSignal;
}

/** A LAN answers a connection in milliseconds; a machine that is asleep or gone answers never. */
export const CONNECT_TIMEOUT_MS = 3000;
/** A model list or a status page is far below this; a server that sends more is not one. */
const MAX_JSON_BYTES = 4 * 1024 * 1024;

const TRAILING_V1 = /\/v1$/u;

/** Where a server's own routes live (`/api/show`, `/props`, `/metrics`), beside the OpenAI-compatible ones. */
export const rootOf = (baseUrl: string): string => baseUrl.replace(TRAILING_V1, "");

/** Sends one request and resolves with the answer as it starts, its body unread. Rejects with {@link UnreachableError} when no connection was made. */
export const lanRequest = async (
    { key }: Pick<ServerEndpoint, "key">,
    url: string,
    { body, connectTimeoutMs = CONNECT_TIMEOUT_MS, headers = {}, method = "GET", signal }: RequestOptions = {},
): Promise<IncomingMessage> =>
    await new Promise((resolve, reject) => {
        const target = new URL(url);
        const isSecure = target.protocol === "https:";

        // Node looks up names only. A literal was checked when it was typed, but the file it is kept in can be edited.
        if (isLiteralOutsideLan(target.hostname)) {
            const refusal = Object.assign(new Error(NOT_LAN_MESSAGE), { code: NOT_LAN });

            reject(new UnreachableError(refusal));

            return;
        }

        let isConnected = false;
        const outgoing = (isSecure ? httpsRequest : httpRequest)(
            target,
            {
                agent: false,
                headers: {
                    ...headers,
                    ...(body !== undefined && { "content-length": String(Buffer.byteLength(body)) }),
                    ...(key !== undefined && { authorization: `Bearer ${key}` }),
                },
                lookup: lanLookup,
                method,
                signal,
            },
            resolve,
        );
        const timer = setTimeout(() => {
            outgoing.destroy(Object.assign(new Error("the server did not answer the connection"), { code: "ETIMEDOUT" }));
        }, connectTimeoutMs);

        outgoing.once("socket", (socket) => {
            socket.once(isSecure ? "secureConnect" : "connect", () => {
                isConnected = true;
                clearTimeout(timer);
            });
        });
        outgoing.once("error", (error) => {
            clearTimeout(timer);
            reject(isConnected || signal?.aborted ? error : new UnreachableError(error));
        });
        outgoing.end(body);
    });

export const readText = async (response: IncomingMessage, maxBytes = MAX_JSON_BYTES): Promise<string> => {
    const chunks: Buffer[] = [];
    let size = 0;

    for await (const chunk of response) {
        size += (chunk as Buffer).length;

        if (size > maxBytes) {
            response.destroy();

            throw new Error("the server sent more than expected");
        }

        chunks.push(chunk as Buffer);
    }

    return Buffer.concat(chunks).toString("utf8");
};

export interface TextAnswer {
    status: number;
    text: string;
}

/** A small request with its whole answer, within `timeoutMs`. */
export const lanText = async (endpoint: Pick<ServerEndpoint, "key">, url: string, options: RequestOptions & { timeoutMs: number }): Promise<TextAnswer> => {
    const deadline = AbortSignal.timeout(options.timeoutMs);
    const response = await lanRequest(endpoint, url, { ...options, signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline });

    return { status: response.statusCode ?? 0, text: await readText(response) };
};

/** The JSON of a 2xx answer, or `undefined` for any other answer, one that is no JSON, and a failure. For questions a server may not know. */
export const lanJson = async (endpoint: Pick<ServerEndpoint, "key">, url: string, options: RequestOptions & { timeoutMs: number }): Promise<unknown> => {
    try {
        const { status, text } = await lanText(endpoint, url, options);

        return status >= 200 && status < 300 ? (JSON.parse(text) as unknown) : undefined;
    } catch {
        return undefined;
    }
};

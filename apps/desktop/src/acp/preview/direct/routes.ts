/** The two ways to a shared page from another computer: directly (`caller.ts`), and through the relay, as a browser goes. */
import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";

import type { AnswerHead, HeaderList, OpenHead, ResetCode } from "@neore/preview-wire/frames";
import { RESET } from "@neore/preview-wire/frames";
import { ANSWER_MS, MAX_MESSAGE_BYTES } from "@neore/preview-wire/limits";
import type { RawData } from "ws";
import { WebSocket, WebSocketServer } from "ws";

import { guarded } from "../../../guarded";
import { bytesOf } from "../link";
import type { Caller, OpenSocket } from "./caller";
import type { Route } from "./door";
import { answeredHeaders } from "./door";

/** What may wait for a side that does not read before the other one is paused. */
const MAX_BACKLOG = 4 * MAX_MESSAGE_BYTES;

const STATUS: Readonly<Record<ResetCode, number>> = { [RESET.busy]: 503, [RESET.failed]: 502, [RESET.gone]: 503, [RESET.tooLarge]: 502 };

/** Whether bytes follow the head of a request. */
const hasBody = ({ headers }: IncomingMessage): boolean => headers["transfer-encoding"] !== undefined || (headers["content-length"] ?? "0") !== "0";

const openOf = ({ method = "GET", url = "/" }: IncomingMessage, kind: OpenHead["kind"], headers: HeaderList, body: boolean): OpenHead => {
    return { body, headers, kind, method, path: url };
};

const breakOff = (response: ServerResponse, status: number): void => {
    if (response.headersSent) {
        // The window sees a broken download, not a whole one that is short.
        response.destroy();
    } else {
        response.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
        response.end("The page could not be loaded from the other computer.");
    }
};

/** A server for the window's own end of WebSockets. It takes no connection by itself. */
const createSockets = (): WebSocketServer =>
    new WebSocketServer({
        allowSynchronousEvents: false,
        // The one the other server chose, if it chose any.
        handleProtocols: (_offered, request) => (request as IncomingMessage & { chosen?: string }).chosen ?? false,
        maxPayload: MAX_MESSAGE_BYTES,
        noServer: true,
        perMessageDeflate: false,
    });

const refuseSocket = (socket: Duplex, status: number): void => {
    socket.end(`HTTP/1.1 ${String(status)} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
};

const CLOSE_CODE = /^(?:1000|1001|1003|1007|1008|1009|1010|1011|3\d{3}|4\d{3})$/u;

const closeSocket = (socket: WebSocket, code: number, reason: string): void => {
    if (CLOSE_CODE.test(String(code))) {
        socket.close(code, reason);
    } else {
        // Without a close of its own, as the other side ended.
        socket.close();
    }
};

const protocolOf = ({ headers }: AnswerHead): string | undefined => headers.find(([name]) => name.toLowerCase() === "sec-websocket-protocol")?.[1];

/** Straight to the other computer. */
export const directRoute = (caller: Caller, there: string): Route => {
    const sockets = createSockets();

    return {
        close: () => {
            caller.close();
            sockets.close();
        },
        name: "direct",
        request: (request, response, headers) => {
            const isBodied = hasBody(request);
            const call = caller.request(openOf(request, "http", headers, isBodied), isBodied ? request : null, {
                end: () => response.end(),
                fail: (code) => breakOff(response, STATUS[code]),
                head: ({ headers: answered, status }) => response.writeHead(status, answeredHeaders(answered, there)),
                write: async (bytes) =>
                    await new Promise((resolve, reject) => {
                        response.write(bytes, (error) => {
                            if (error) {
                                reject(error);
                            } else {
                                resolve();
                            }
                        });
                    }),
            });

            response.on("close", () => {
                if (!response.writableFinished) {
                    call.cancel();
                }
            });
        },
        upgrade: (request, socket, head, headers) => {
            const state: { local?: WebSocket; remote?: OpenSocket } = {};

            state.remote = caller.connect(openOf(request, "ws", headers, false), {
                close: (code, reason) => {
                    if (state.local !== undefined) {
                        closeSocket(state.local, code, reason);
                    }
                },
                fail: (code) => {
                    if (state.local === undefined) {
                        refuseSocket(socket, STATUS[code]);
                    } else {
                        state.local.terminate();
                    }
                },
                message: async (message, isBinary) =>
                    await new Promise((resolve) => {
                        if (state.local === undefined) {
                            resolve();
                        } else {
                            // Whether it was taken or is lost with the socket: the next one follows either way.
                            state.local.send(message, { binary: isBinary }, () => resolve());
                        }
                    }),
                open: (answer) => {
                    if (answer.status !== 101) {
                        refuseSocket(socket, answer.status);

                        return;
                    }

                    sockets.handleUpgrade(Object.assign(request, { chosen: protocolOf(answer) }), socket, head, (local) => {
                        const waiting = { count: 0 };

                        state.local = local;
                        local.on(
                            "message",
                            guarded(
                                async (data: RawData, isBinary: boolean) => {
                                    // No more of them until this one is on its way.
                                    waiting.count += 1;
                                    local.pause();

                                    try {
                                        await state.remote?.send(bytesOf(data), isBinary);
                                    } finally {
                                        waiting.count -= 1;

                                        if (waiting.count === 0) {
                                            local.resume();
                                        }
                                    }
                                },
                                // The link broke under it: the page's socket ends with it, instead of staying paused.
                                () => {
                                    local.terminate();
                                },
                            ),
                        );
                        local.on("close", (code, reason) => state.remote?.close(code, reason.toString()));
                        local.on("error", () => {});
                    });
                },
            });
            socket.on("close", () => state.remote?.close(1001, ""));
        },
    };
};

export interface RelayAccess {
    /** The cookie the relay gave for the ticket, name and value. */
    cookie: string;
    host: string;
    /** Only a test has a relay without TLS. */
    isPlain?: boolean;
}

/** The window's cookies with the relay's own, which the window never sees. */
const withCookie = (headers: HeaderList, cookie: string): Record<string, string[] | string> => {
    const sent: Record<string, string[] | string> = Object.create(null) as Record<string, string[] | string>;

    for (const [rawName, value] of headers) {
        const name = rawName.toLowerCase();
        const before = sent[name];

        sent[name] = before === undefined ? value : [before, value].flat();
    }

    sent.cookie = [sent.cookie ?? [], cookie].flat().join("; ");

    return sent;
};

/** Through the relay, on the share's own address there. */
export const relayRoute = ({ cookie, host, isPlain = false }: RelayAccess): Route => {
    const there = `https://${host}`;
    const client = isPlain ? http : https;
    const agent = new client.Agent({ keepAlive: true, maxSockets: 32 });
    const sockets = createSockets();

    return {
        close: () => {
            agent.destroy();
            sockets.close();
        },
        name: "relay",
        request: (request, response, headers) => {
            const call = client.request(
                `${isPlain ? "http" : "https"}://${host}${request.url ?? "/"}`,
                { agent, headers: { ...withCookie(headers, cookie), ...hasBody(request) && { "transfer-encoding": "chunked" } }, method: request.method, timeout: ANSWER_MS },
                (answer) => {
                    const answered: HeaderList = [];

                    for (let index = 0; index < answer.rawHeaders.length; index += 2) {
                        answered.push([answer.rawHeaders[index] ?? "", answer.rawHeaders[index + 1] ?? ""]);
                    }

                    call.setTimeout(0);
                    response.writeHead(answer.statusCode ?? 502, answeredHeaders(answered, there));
                    answer.pipe(response);
                    answer.on("error", () => response.destroy());
                },
            );

            call.on("timeout", () => call.destroy());
            call.on("error", () => breakOff(response, 502));
            response.on("close", () => call.destroy());
            request.pipe(call);
        },
        upgrade: (request, socket, head, headers) => {
            const protocols = headers
                .filter(([name]) => name.toLowerCase() === "sec-websocket-protocol")
                .flatMap(([, value]) => value.split(","))
                .map((protocol) => protocol.trim());
            const sent = withCookie(headers.filter(([name]) => name.toLowerCase() !== "sec-websocket-protocol"), cookie);
            const remote = new WebSocket(`${isPlain ? "ws" : "wss"}://${host}${request.url ?? "/"}`, protocols, {
                allowSynchronousEvents: false,
                followRedirects: false,
                handshakeTimeout: ANSWER_MS,
                headers: sent,
                maxPayload: MAX_MESSAGE_BYTES,
                perMessageDeflate: false,
            });
            const early: { data: Uint8Array; isBinary: boolean }[] = [];
            const pass = (from: WebSocket, to: WebSocket): void => {
                from.on("message", (data: RawData, isBinary) => {
                    to.send(bytesOf(data), { binary: isBinary }, () => {
                        if (from.isPaused && to.bufferedAmount < MAX_BACKLOG) {
                            from.resume();
                        }
                    });

                    if (to.bufferedAmount >= MAX_BACKLOG) {
                        from.pause();
                    }
                });
                from.on("close", (code, reason) => closeSocket(to, code, reason.toString()));
                from.on("error", () => to.terminate());
            };

            // What comes before the window has its end.
            const keep = (data: RawData, isBinary: boolean): void => {
                early.push({ data: Uint8Array.from(bytesOf(data)), isBinary });
            };

            remote.on("message", keep);
            remote.on("unexpected-response", (_call, answer) => {
                refuseSocket(socket, answer.statusCode ?? 502);
                remote.terminate();
            });
            remote.on("error", () => {
                if (remote.readyState !== WebSocket.OPEN) {
                    refuseSocket(socket, 502);
                }
            });
            remote.on("open", () => {
                sockets.handleUpgrade(Object.assign(request, { chosen: remote.protocol === "" ? undefined : remote.protocol }), socket, head, (local) => {
                    remote.off("message", keep);

                    for (const { data, isBinary } of early) {
                        local.send(data, { binary: isBinary });
                    }

                    pass(remote, local);
                    pass(local, remote);
                });
            });
            socket.on("close", () => {
                if (remote.readyState === WebSocket.CONNECTING) {
                    remote.terminate();
                }
            });
        },
    };
};

/**
 * Tells the relay that somebody looks at the page, which it cannot see when that goes straight to the other computer: a share nobody looks at ends. `false` when
 * the relay no longer has the share.
 */
export const stayAtRelay = async ({ cookie, host }: RelayAccess): Promise<boolean> => {
    const response = await fetch(`https://${host}/__neore/here`, { headers: { cookie }, redirect: "manual", signal: AbortSignal.timeout(10_000) });

    await response.body?.cancel();

    return response.status !== 401;
};

/**
 * Enters the share at the relay with a ticket, as the app's page would: `site` is the app's origin. Resolves the relay's cookie, or undefined when it let nobody
 * in.
 */
export const enterRelay = async ({ host, site, ticket }: { host: string; site: string; ticket: string }): Promise<RelayAccess | undefined> => {
    const response = await fetch(`https://${host}/__neore/enter`, {
        body: new URLSearchParams({ ticket }),
        headers: { origin: site },
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
    });

    await response.body?.cancel();

    const cookie = response.headers
        .getSetCookie()
        .find((candidate) => candidate.startsWith("__Host-neore_pv="))
        ?.split(";", 1)[0];

    return cookie !== undefined && response.status === 303 ? { cookie, host } : undefined;
};

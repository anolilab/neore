/**
 * The computer's end of a shared preview: a connection to the relay (`services/preview-relay`), or to another computer of the person's directly (`direct/`), and
 * behind it the ONE server on this computer the person chose to share. What comes in are frames that carry a method, a path, headers and bytes. Where they go is fixed when the tunnel is made: a frame cannot
 * name a host, a port or a scheme (`readOpen` takes a path only), so whoever writes the frames reaches this server and nothing else here.
 *
 * It imports the wire, Node's own client and `ws`, and nothing of the app: no IPC, no device core, no manager (`tunnel.test.ts` holds it to that).
 */
import type { IncomingMessage } from "node:http";
import http from "node:http";

import type { Frame, FrameType, HeaderList, OpenHead, ResetCode } from "@neore/preview-wire/frames";
import {
    CHUNK_BYTES,
    closePayload,
    creditPayload,
    decodeFrame,
    encodeFrame,
    headPayload,
    INITIAL_CREDIT,
    MessageJoiner,
    messagePieces,
    readClose,
    readNumber,
    readOpen,
    ReceiveWindow,
    RESET,
    resetPayload,
    sendableHeaders,
    SendWindow,
} from "@neore/preview-wire/frames";
import {
    ANSWER_MS,
    MAX_HEAD_BYTES,
    MAX_MESSAGE_BYTES,
    MAX_REQUEST_BYTES,
    MAX_REQUESTS,
    MAX_RESPONSE_BYTES,
    MAX_SHARE_BYTES,
    MAX_VIEWER_SOCKETS,
} from "@neore/preview-wire/limits";
import { WebSocket } from "ws";

import type { Link } from "./link";
import { bytesOf, LOST } from "./link";

/** The one server: a literal loopback address and its port, as the preview's own checks made them (`eligibility.ts`). */
export interface TunnelTarget {
    address: string;
    port: number;
}

export interface TunnelOptions {
    log: (message: string) => void;
    /** Told once when the connection is over, with the relay's close code. */
    onOver: (code: number) => void;
    /** The share's own origin, as the browser of a viewer sees it. */
    origin: string;
    /** Whether the server is still the one that was shared. Asked before anything is sent to it. */
    stillServes: () => Promise<boolean>;
    target: TunnelTarget;
}

export interface Tunnel {
    close: () => void;
}

const PING_MS = 15_000;
/** Without a word from the relay for this long the connection is taken for dead: a computer that slept does not notice otherwise. */
const SILENT_MS = 40_000;
const CONNECT_MS = 15_000;
/** Frames of one stream kept while the server is looked at again; their bytes are what the relay may send unasked. */
const MAX_EARLY = 1024;
/** What may wait for the relay to read it. All streams together may send about 10 MiB unasked: more means that it reads nothing. */
const MAX_UNREAD = 32 * 1024 * 1024;
/** What a message costs of the share's bytes beside its own: an empty one is work too. */
const MESSAGE_COST = 64;

/** The relay takes them out as well; a browser's own words about its connection to the relay are not about this one. */
const NOT_PASSED = new Set([
    "connection",
    "content-length",
    "expect",
    "host",
    "keep-alive",
    "origin",
    "proxy-authorization",
    "proxy-connection",
    "referer",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
]);

const LEADING_SLASHES = /^\/+/u;
const LOCAL_NAMES = new Set(["127.0.0.1", "[::1]", "localhost"]);

interface Stream {
    /** Handles one frame; false when the relay broke the agreement. */
    frame: (type: FrameType, payload: Uint8Array) => boolean;
    gone: () => void;
}

type Headers = Record<string, string[] | string>;

const hostOf = ({ address, port }: TunnelTarget): string => `${address.includes(":") ? `[${address}]` : address}:${String(port)}`;

/**
 * The headers as the server would get them from a browser on this computer: a dev server refuses a host or an origin it does not know. Only the share's own
 * origin is turned into the server's; any other is left out, never passed on as if it were.
 */
export const localHeaders = (sent: HeaderList, target: TunnelTarget, origin: string): Headers => {
    const local = `http://${hostOf(target)}`;
    // Without a prototype: a header may have the name of anything an object is born with.
    const headers = Object.assign(Object.create(null) as Headers, { host: hostOf(target) });

    for (const [rawName, value] of sent) {
        const name = rawName.toLowerCase();

        if (name === "origin" && value === origin) {
            headers.origin = local;
        } else if (name === "referer" && value.startsWith(`${origin}/`)) {
            headers.referer = `${local}${value.slice(origin.length)}`;
        } else if (!NOT_PASSED.has(name) && !name.startsWith("sec-websocket-")) {
            const before = headers[name];

            headers[name] = before === undefined ? value : [before, value].flat();
        }
    }

    return headers;
};

/** Where the server sends the browser on its own address becomes a path: the viewer is on another one. A place elsewhere stays as it is. */
export const localPath = (location: string, target: TunnelTarget): string => {
    const url = URL.parse(location, `http://${hostOf(target)}/`);
    const isHere = url !== null && url.protocol === "http:" && url.port === String(target.port) && (url.host === hostOf(target) || LOCAL_NAMES.has(url.hostname));

    // Two slashes at the start would name another host.
    return isHere ? `${url.pathname.replace(LEADING_SLASHES, "/")}${url.search}${url.hash}` : location;
};

/** A page of another site asked. The relay lets none through; what it sent on without its origin could pass for the server's own page. */
const isForeign = ({ headers }: OpenHead, origin: string): boolean =>
    headers.some(([name, value]) => name.toLowerCase() === "origin" && value !== origin && value !== "null");

/** A status that ends an answer, or the server's own mistake: the relay can pass on no other. */
const statusOf = ({ statusCode = 502 }: IncomingMessage): number => (statusCode >= 200 && statusCode <= 599 ? statusCode : 502);

const answerHead = (answer: IncomingMessage, target: TunnelTarget): Uint8Array | undefined => {
    const headers: HeaderList = [];

    for (let index = 0; index < answer.rawHeaders.length; index += 2) {
        const name = answer.rawHeaders[index] ?? "";
        const value = answer.rawHeaders[index + 1] ?? "";

        headers.push([name, name.toLowerCase() === "location" ? localPath(value, target) : value]);
    }

    return headPayload({ headers: sendableHeaders(headers), status: statusOf(answer) });
};

/** Serves what comes over a link. How it was made, and to whom, is the caller's. */
export const openTunnel = (relay: Link, options: TunnelOptions): Tunnel => {
    const { origin, target } = options;
    const streams = new Map<number, Stream>();
    const state = { bytes: 0, heardAt: Date.now(), isOver: false, requests: new Set<number>(), sockets: new Set<number>() };

    const over = (code: number): void => {
        if (state.isOver) {
            return;
        }

        state.isOver = true;
        clearInterval(pinging);
        clearTimeout(connecting);

        for (const stream of streams.values()) {
            stream.gone();
        }

        streams.clear();
        relay.close();
        options.onOver(code);
    };
    const send = (type: FrameType, stream: number, payload?: Uint8Array): void => {
        if (state.isOver || !relay.isOpen) {
            return;
        }

        relay.send(encodeFrame(type, stream, payload));

        if (relay.bufferedAmount > MAX_UNREAD) {
            options.log("[preview] the relay does not read what it is sent");
            over(LOST);
        }
    };
    /** Counts what passes; false once the share has used up what it may. */
    const canPass = (bytes: number): boolean => {
        state.bytes += bytes;

        return state.bytes <= MAX_SHARE_BYTES;
    };
    const refuse = (id: number, code: ResetCode): void => send("reset", id, resetPayload(code));

    /** One request: to the server, and its answer back as fast as the relay takes it. */
    const request = (id: number, open: OpenHead, leave: () => void): Stream => {
        const outgoing = new SendWindow();
        const incoming = new ReceiveWindow();
        const progress = { hasEnded: false, received: 0 };
        const headers = localHeaders(open.headers, target, origin);

        if (open.body) {
            headers["transfer-encoding"] = "chunked";
        } else if (open.method !== "GET" && open.method !== "HEAD") {
            headers["content-length"] = "0";
        }

        // A connection of its own: none is kept open to a server that may not be the same one the next time. The server is not told so, or it would hang up on
        // the rest of a request it answered early, and the answer would be lost with it.
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        const call = http.request({
            agent,
            headers,
            host: target.address,
            maxHeaderSize: MAX_HEAD_BYTES,
            method: open.method,
            path: open.path,
            port: target.port,
            setHost: false,
            timeout: ANSWER_MS,
        });
        const finish = (): boolean => {
            if (!streams.delete(id)) {
                return false;
            }

            outgoing.close();
            leave();

            // Answered before all of it was sent: the server does not want the rest.
            if (open.body && !progress.hasEnded) {
                call.destroy();
            }

            agent.destroy();

            return true;
        };
        const fail = (code: ResetCode): void => {
            if (!finish()) {
                return;
            }

            refuse(id, code);
            call.destroy();
        };

        const sendAnswer = async (answer: IncomingMessage): Promise<void> => {
            let sent = 0;

            const chunks: AsyncIterable<Buffer> = answer.iterator({ destroyOnReturn: true });

            for await (const chunk of chunks) {
                sent += chunk.length;

                if (sent > MAX_RESPONSE_BYTES || !canPass(chunk.length)) {
                    fail(RESET.tooLarge);

                    return;
                }

                let from = 0;

                while (from < chunk.length) {
                    // eslint-disable-next-line no-await-in-loop -- in order, as the relay has room for more
                    const taken = await outgoing.take(Math.min(chunk.length - from, CHUNK_BYTES));

                    // Nobody waits for the rest.
                    if (taken === 0) {
                        return;
                    }

                    send("data", id, chunk.subarray(from, from + taken));
                    from += taken;
                }
            }

            if (finish()) {
                send("end", id);
            }
        };

        call.on("response", (answer) => {
            const head = answerHead(answer, target);

            // An answer may take as long as it likes once it has begun: a page of events never ends.
            call.setTimeout(0);

            if (head === undefined) {
                fail(RESET.failed);

                return;
            }

            send("head", id, head);

            // eslint-disable-next-line unicorn/prefer-await -- a listener is not waited for
            sendAnswer(answer).catch(() => {
                fail(RESET.failed);
            });
        });
        call.on("timeout", () => fail(RESET.failed));
        // The server is not there, or hung up. Its own words stay here.
        call.on("error", () => fail(RESET.failed));
        // An upgrade nobody asked for.
        call.on("upgrade", (_answer, socket) => {
            socket.destroy();
            fail(RESET.failed);
        });

        if (!open.body) {
            call.end();
        }

        return {
            frame: (type, payload) => {
                switch (type) {
                    case "credit": {
                        return outgoing.grant(readNumber(payload));
                    }
                    case "data": {
                        progress.received += payload.length;

                        if (!open.body || progress.hasEnded || payload.length === 0 || payload.length > CHUNK_BYTES || !incoming.take(payload.length)) {
                            return false;
                        }

                        if (progress.received > MAX_REQUEST_BYTES || !canPass(payload.length)) {
                            fail(RESET.tooLarge);

                            return true;
                        }

                        // A copy, because the message it came in is reused; room for more once the server has taken it.
                        call.write(Buffer.from(payload), (error) => {
                            if (error || !streams.has(id)) {
                                return;
                            }

                            incoming.give(payload.length);
                            send("credit", id, creditPayload(payload.length));
                        });

                        return true;
                    }
                    case "end": {
                        if (!open.body || progress.hasEnded) {
                            return false;
                        }

                        progress.hasEnded = true;
                        call.end();

                        return true;
                    }
                    case "reset": {
                        finish();
                        call.destroy();

                        return true;
                    }
                    default: {
                        return false;
                    }
                }
            },
            gone: () => {
                finish();
                call.destroy();
            },
        };
    };

    /** One WebSocket: to the same server, message by message. */
    const bridge = (id: number, open: OpenHead, leave: () => void): Stream => {
        const outgoing = new SendWindow();
        const incoming = new ReceiveWindow();
        const joiner = new MessageJoiner(MAX_MESSAGE_BYTES);
        const protocols = open.headers
            .filter(([name]) => name.toLowerCase() === "sec-websocket-protocol")
            .flatMap(([, value]) => value.split(","))
            .map((protocol) => protocol.trim())
            .filter((protocol) => protocol !== "");
        const progress = { isOpen: false, sending: Promise.resolve(), waiting: 0 };

        const local = new WebSocket(`ws://${hostOf(target)}${open.path}`, protocols, {
            // One message at a time: a server that sends thousands at once would otherwise hold up the whole app, and `pause` would come too late.
            allowSynchronousEvents: false,
            followRedirects: false,
            handshakeTimeout: ANSWER_MS,
            headers: localHeaders(open.headers, target, origin),
            maxPayload: MAX_MESSAGE_BYTES,
            perMessageDeflate: false,
        });
        const finish = (): boolean => {
            if (!streams.delete(id)) {
                return false;
            }

            outgoing.close();
            leave();

            return true;
        };
        const fail = (code: ResetCode): void => {
            if (!finish()) {
                return;
            }

            refuse(id, code);
            local.terminate();
        };
        const sendMessage = async (message: Uint8Array, isBinary: boolean): Promise<void> => {
            for (const piece of messagePieces(message)) {
                let paid = 0;

                while (paid < piece.length) {
                    // eslint-disable-next-line no-await-in-loop -- in order, as the relay has room for more
                    const taken = await outgoing.take(piece.length - paid);

                    if (taken === 0) {
                        return;
                    }

                    paid += taken;
                }

                send(isBinary ? "binary" : "text", id, piece);
            }

            progress.waiting -= 1;

            if (progress.waiting === 0) {
                local.resume();
            }
        };
        /** The queue: each message goes after the one before. One that could not be sent ends the stream, and the queue goes on. */
        const sendAfter = async (before: Promise<void>, message: Uint8Array, isBinary: boolean): Promise<void> => {
            await before;

            try {
                await sendMessage(message, isBinary);
            } catch {
                fail(RESET.failed);
            }
        };
        /** What the server said last goes first. */
        const closeAfterSending = async (code: number, reason: string): Promise<void> => {
            await progress.sending;

            if (finish()) {
                send("close", id, closePayload(code, reason));
            }
        };

        local.on("open", () => {
            const head = headPayload({ headers: local.protocol === "" ? [] : [["sec-websocket-protocol", local.protocol]], status: 101 });

            if (head === undefined) {
                fail(RESET.failed);

                return;
            }

            progress.isOpen = true;
            send("head", id, head);
        });
        local.on("unexpected-response", (call, answer) => {
            const head = headPayload({ headers: [], status: statusOf(answer) });
            const wasOpen = finish();

            if (wasOpen && head !== undefined) {
                send("head", id, head);
            }

            call.destroy();
        });
        local.on("message", (data, isBinary) => {
            const message = bytesOf(data);

            if (!canPass(message.length + MESSAGE_COST)) {
                fail(RESET.tooLarge);

                return;
            }

            // No more of them until this one is on its way.
            progress.waiting += 1;
            local.pause();
            progress.sending = sendAfter(progress.sending, message, isBinary);
        });
        local.on("close", (code, reason) => {
            void closeAfterSending(code, reason.toString());
        });
        local.on("error", () => fail(RESET.failed));

        return {
            frame: (type, payload) => {
                switch (type) {
                    case "binary":
                    case "text": {
                        const message = joiner.add(type, payload);

                        if (message === false || !progress.isOpen || !incoming.take(payload.length)) {
                            return false;
                        }

                        const give = (): void => {
                            if (!streams.has(id)) {
                                return;
                            }

                            incoming.give(payload.length);
                            send("credit", id, creditPayload(payload.length));
                        };

                        if (message === undefined) {
                            give();
                        } else if (canPass(message.length + MESSAGE_COST)) {
                            local.send(message, { binary: type === "binary" }, (error) => {
                                if (!error) {
                                    give();
                                }
                            });
                        } else {
                            fail(RESET.tooLarge);
                        }

                        return true;
                    }
                    case "close": {
                        const { code, reason } = readClose(payload);

                        finish();
                        local.close(code, reason);

                        return true;
                    }
                    case "credit": {
                        return outgoing.grant(readNumber(payload));
                    }
                    case "reset": {
                        finish();
                        local.terminate();

                        return true;
                    }
                    default: {
                        return false;
                    }
                }
            },
            gone: () => {
                finish();
                local.terminate();
            },
        };
    };

    /** What arrives for a stream while the server is looked at again. Little: nothing more comes without credit. */
    const begin = (id: number, open: OpenHead): void => {
        const early: Frame[] = [];
        let earlyBytes = 0;
        const places = open.kind === "ws" ? state.sockets : state.requests;

        places.add(id);

        const leave = (): void => {
            places.delete(id);
        };

        streams.set(id, {
            frame: (type, payload) => {
                if (type === "reset") {
                    streams.delete(id);
                    leave();
                }

                earlyBytes += payload.length;

                if (early.length >= MAX_EARLY || earlyBytes > INITIAL_CREDIT) {
                    return false;
                }

                early.push({ payload: Uint8Array.from(payload), stream: id, type });

                return true;
            },
            gone: leave,
        });

        const start = async (): Promise<void> => {
            const isSame = await options.stillServes();

            // Given up meanwhile.
            if (!streams.has(id)) {
                return;
            }

            if (!isSame) {
                streams.delete(id);
                leave();
                refuse(id, RESET.gone);

                return;
            }

            const stream = open.kind === "ws" ? bridge(id, open, leave) : request(id, open, leave);

            streams.set(id, stream);

            for (const { payload, type } of early) {
                if (!stream.frame(type, payload)) {
                    over(PROTOCOL);

                    return;
                }
            }
        };

        // eslint-disable-next-line unicorn/prefer-await -- not awaited: the frames of other streams go on
        start().catch(() => {
            leave();

            if (streams.delete(id)) {
                refuse(id, RESET.failed);
            }
        });
    };

    const deliver = ({ payload, stream: id, type }: Frame): boolean => {
        if (type === "pong") {
            return true;
        }

        // Another computer of the person's asks whether this one is still there.
        if (type === "ping") {
            send("pong", 0);

            return true;
        }

        if (type !== "open") {
            // What still comes for a stream that is over is nobody's.
            return streams.get(id)?.frame(type, payload) ?? true;
        }

        const open = readOpen(payload);

        if (open === undefined || streams.has(id)) {
            return false;
        }

        const isFull = open.kind === "ws" ? state.sockets.size >= MAX_VIEWER_SOCKETS : state.requests.size >= MAX_REQUESTS;

        if (isForeign(open, origin)) {
            refuse(id, RESET.failed);
        } else if (isFull) {
            refuse(id, RESET.busy);
        } else {
            begin(id, open);
        }

        return true;
    };

    relay.onClose((code) => over(code));

    const connecting = setTimeout(over, CONNECT_MS, LOST);

    relay.onOpen(() => clearTimeout(connecting));

    const pinging = setInterval(() => {
        if (Date.now() - state.heardAt > SILENT_MS) {
            over(LOST);
        } else {
            send("ping", 0);
        }
    }, PING_MS);

    // Last: a link may have messages already, and the end of it must have somebody to tell.
    relay.onMessage((message) => {
        state.heardAt = Date.now();

        const frame = decodeFrame(message);

        if (frame === undefined || !deliver(frame)) {
            options.log("[preview] the relay sent something that is no frame");
            over(PROTOCOL);
        }
    });

    return { close: () => over(ENDED_HERE) };
};

/** A newer connection of this computer took its place. */
export const REPLACED = 4003;
/** Ends of this side: closed here, and a peer that broke the agreement. */
export const ENDED_HERE = 1000;
const PROTOCOL = 1002;

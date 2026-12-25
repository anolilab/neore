/**
 * The relay's end of the one connection to a computer. It turns a viewer's requests and WebSockets into streams of frames and the frames that
 * come back into answers. Bytes pass through and are kept nowhere: each side sends only what the other has room for.
 */
import type { AnswerHead, Frame, FrameType, HeaderList, OpenHead, ResetCode } from "@neore/preview-wire/frames";
import {
    CHUNK_BYTES,
    closePayload,
    creditPayload,
    decodeFrame,
    encodeFrame,
    headPayload,
    MessageJoiner,
    messagePieces,
    readAnswer,
    readClose,
    readNumber,
    ReceiveWindow,
    RESET,
    resetPayload,
    SendWindow,
} from "@neore/preview-wire/frames";
import { ANSWER_MS, MAX_MESSAGE_BYTES, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES } from "@neore/preview-wire/limits";

import { Pile } from "./pile";

/** What a viewer's socket may have waiting for the computer. A browser cannot be told to pause one, so past this it is closed. */
const MAX_SOCKET_BACKLOG = 4 * MAX_MESSAGE_BYTES;

/** What may wait for a viewer who does not read: a sleeping phone, or a page that never meant to. */
const MAX_UNREAD = 8 * MAX_MESSAGE_BYTES;

/** What a message costs beside its bytes: an empty one is not free. */
const MESSAGE_COST = 256;

/** The computer says it is there every 15 seconds. */
const MAX_PINGS_PER_MINUTE = 60;

/** Answers that never have a body. */
const BODILESS = new Set([101, 204, 205, 304]);

export type Refusal = { refused: ResetCode };

export interface Answer extends AnswerHead {
    body: ReadableStream<Uint8Array> | null;
}

export interface Bridge extends AnswerHead {
    /** The viewer's end, when the server took the connection. */
    socket?: WebSocket;
}

interface Stream {
    /** Handles one frame; false when the computer broke the agreement. */
    frame: (type: FrameType, payload: Uint8Array) => boolean;
    /** The connection to the computer is gone. */
    gone: () => void;
}

/** Copies, because the bytes of a frame belong to the message it came in. */
const text = (bytes: Uint8Array): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

export class Tunnel {
    private isOver = false;

    private nextStream = 1;

    private readonly streams = new Map<number, Stream>();

    private readonly pings = { count: 0, from: 0 };

    public constructor(
        private readonly socket: WebSocket,
        /** The sockets of viewers: open, being opened, or closed here with bytes the viewer has yet to take. The share's count: it outlives this connection. */
        private readonly sockets: { count: number },
        /** Counts the bytes that pass; false when the share has used up what it may. */
        private readonly canPass: (bytes: number) => boolean,
        private readonly onOver: () => void,
    ) {
        socket.addEventListener("message", ({ data }) => {
            const frame = decodeFrame(data);

            if (frame === undefined || !this.deliver(frame)) {
                this.end(4002, "protocol");
            }
        });
        socket.addEventListener("close", () => this.end(1000, ""));
        socket.addEventListener("error", () => this.end(1000, ""));
    }

    /** One request and its answer. The promise is settled by the answer's head; its body follows as it comes. */
    public async request(open: OpenHead, body: ReadableStream<Uint8Array> | null, signal: AbortSignal, onOver: () => void): Promise<Answer | Refusal> {
        return await new Promise((resolve) => {
            const id = this.nextStream;
            const outgoing = new SendWindow();
            const incoming = new ReceiveWindow();
            const { readable, writable } = new IdentityTransformStream();
            const writer = writable.getWriter();
            const state: { hasAnswered: boolean; hasEnded: boolean; isWriting: boolean; pile: Pile; received: number } = {
                hasAnswered: false,
                hasEnded: false,
                isWriting: false,
                pile: new Pile(),
                received: 0,
            };

            this.nextStream += 1;

            /** The stream is over. The place it held at the computer is given up, unless its last bytes still wait for the viewer. */
            const finish = (isWaiting = false): void => {
                clearTimeout(timer);
                outgoing.close();
                this.streams.delete(id);

                if (!isWaiting) {
                    onOver();
                }
            };
            const closeWriter = async (): Promise<void> => {
                try {
                    await writer.close();
                } catch {
                    // The viewer went away.
                } finally {
                    onOver();
                }
            };
            /** Over before its end: the viewer gets an error page if nothing was sent yet, a broken download if something was. */
            const fail = (code: ResetCode, isOurs: boolean): void => {
                finish();

                if (isOurs) {
                    this.send("reset", id, resetPayload(code));
                }

                writer.abort(new Error("The preview's answer broke off.")).catch(() => {});
                resolve({ refused: code });
            };
            const timer = setTimeout(fail, ANSWER_MS, RESET.failed, true);
            const failOnce = (code: ResetCode): void => {
                if (this.streams.has(id)) {
                    fail(code, true);
                }
            };
            /** Hands bytes to the viewer, and makes room for as many once they are taken. */
            const passOn = async (): Promise<void> => {
                if (state.isWriting) {
                    return;
                }

                state.isWriting = true;

                try {
                    // What came while the last bytes were taken goes in one piece: a write for each of a thousand tiny frames would cost far more than
                    // they carry.
                    while (!state.pile.isEmpty) {
                        const bytes = state.pile.take();

                        await writer.write(bytes);
                        incoming.give(bytes.length);
                        this.send("credit", id, creditPayload(bytes.length));
                    }

                    state.isWriting = false;

                    if (state.hasEnded) {
                        await closeWriter();
                    }
                } catch {
                    // The viewer went away.
                    if (state.hasEnded) {
                        onOver();
                    } else {
                        failOnce(RESET.gone);
                    }
                }
            };
            const sendBody = async (from: ReadableStream<Uint8Array>): Promise<void> => {
                try {
                    const isWhole = await this.sendBody(id, from, outgoing);

                    if (!isWhole) {
                        failOnce(RESET.tooLarge);
                    }
                } catch {
                    // The viewer stopped sending.
                    failOnce(RESET.gone);
                }
            };

            this.streams.set(id, {
                frame: (type, payload) => {
                    switch (type) {
                        case "credit": {
                            return outgoing.grant(readNumber(payload));
                        }
                        case "data": {
                            state.received += payload.length;

                            if (!state.hasAnswered || payload.length === 0 || payload.length > CHUNK_BYTES || !incoming.take(payload.length)) {
                                return false;
                            }

                            if (state.received > MAX_RESPONSE_BYTES || !this.canPass(payload.length)) {
                                fail(RESET.tooLarge, true);

                                return true;
                            }

                            state.pile.add(payload);
                            passOn();

                            return true;
                        }
                        case "end": {
                            // An answer that never began: the connection ends, and with it this stream, which tells the viewer.
                            if (!state.hasAnswered) {
                                return false;
                            }

                            finish(true);
                            state.hasEnded = true;

                            // Otherwise the one that writes closes it, after the last bytes.
                            if (!state.isWriting) {
                                closeWriter();
                            }

                            return true;
                        }
                        case "head": {
                            const head = readAnswer(payload);

                            if (head === undefined || state.hasAnswered || head.status < 200) {
                                return false;
                            }

                            state.hasAnswered = true;
                            clearTimeout(timer);

                            const isBodiless = open.method === "HEAD" || BODILESS.has(head.status);

                            // Nothing more is needed of it: what still comes is for a stream that is over.
                            if (isBodiless) {
                                finish();
                                readable.cancel().catch(() => {});
                            }

                            resolve({ ...head, body: isBodiless ? null : readable });

                            return true;
                        }
                        case "reset": {
                            fail((readNumber(payload) ?? RESET.failed) as ResetCode, false);

                            return true;
                        }
                        default: {
                            return false;
                        }
                    }
                },
                gone: () => fail(RESET.failed, false),
            });

            signal.addEventListener("abort", () => failOnce(RESET.gone));

            if (signal.aborted) {
                fail(RESET.gone, false);

                return;
            }

            const head = headPayload(open);

            if (head === undefined) {
                fail(RESET.tooLarge, false);

                return;
            }

            this.send("open", id, head);

            if (body !== null) {
                sendBody(body);
            }
        });
    }

    /** One WebSocket of a viewer. The viewer's end exists only once the server has taken the connection. */
    public async connect(open: OpenHead, signal: AbortSignal, onMessage: () => void): Promise<Bridge | Refusal> {
        return await new Promise((resolve) => {
            const id = this.nextStream;
            const outgoing = new SendWindow();
            const incoming = new ReceiveWindow();
            const joiner = new MessageJoiner(MAX_MESSAGE_BYTES);
            const state: { backlog: number; isOver: boolean; ours?: WebSocket; sending: Promise<void> } = {
                backlog: 0,
                isOver: false,
                sending: Promise.resolve(),
            };

            this.nextStream += 1;
            this.sockets.count += 1;

            const leave = (): void => {
                if (state.isOver) {
                    return;
                }

                state.isOver = true;
                this.sockets.count -= 1;
            };
            /** Ends both sides of the bridge, whichever began it. */
            const finish = (code: number, reason: string): void => {
                clearTimeout(timer);
                outgoing.close();
                this.streams.delete(id);

                // One that was open gives its place back when its viewer has closed as well: until then what they did not take is still held.
                if (state.ours === undefined) {
                    leave();
                }

                try {
                    state.ours?.close(code, reason);
                } catch {
                    // It is closed already.
                }

                resolve({ refused: RESET.failed });
            };
            const giveUp = (code: number, reason: string): void => {
                if (!this.streams.has(id)) {
                    return;
                }

                this.send("reset", id, resetPayload(RESET.gone));
                finish(code, reason);
            };
            const timer = setTimeout(giveUp, ANSWER_MS, 1001, "");

            const sendMessage = async (type: "binary" | "text", message: Uint8Array): Promise<void> => {
                for (const piece of messagePieces(message)) {
                    let paid = 0;

                    while (paid < piece.length) {
                        const taken = await outgoing.take(piece.length - paid);

                        if (taken === 0) {
                            return;
                        }

                        paid += taken;
                    }

                    this.send(type, id, piece);
                }

                state.backlog -= message.length + MESSAGE_COST;
            };

            const accept = (head: AnswerHead): void => {
                const pair = new WebSocketPair();
                const [theirs, ours] = [pair[0], pair[1]];

                state.ours = ours;
                ours.accept();
                ours.binaryType = "arraybuffer";

                ours.addEventListener("message", ({ data }) => {
                    const isText = typeof data === "string";
                    const message = isText ? new TextEncoder().encode(data) : new Uint8Array(data as ArrayBuffer);

                    onMessage();
                    state.backlog += message.length + MESSAGE_COST;

                    if (message.length > MAX_MESSAGE_BYTES || state.backlog > MAX_SOCKET_BACKLOG || !this.canPass(message.length + MESSAGE_COST)) {
                        giveUp(1009, "too large");

                        return;
                    }

                    state.sending = state.sending.then(async () => await sendMessage(isText ? "text" : "binary", message));
                });
                ours.addEventListener("close", ({ code, reason }) => {
                    leave();

                    if (!this.streams.has(id)) {
                        return;
                    }

                    this.send("close", id, closePayload(code, reason));
                    finish(1000, "");
                });
                ours.addEventListener("error", () => {
                    leave();
                    giveUp(1011, "");
                });

                clearTimeout(timer);
                resolve({ ...head, socket: theirs });
            };

            this.streams.set(id, {
                frame: (type, payload) => {
                    switch (type) {
                        case "binary":
                        case "text": {
                            const message = joiner.add(type, payload);

                            if (message === false || state.ours === undefined || !incoming.take(payload.length)) {
                                return false;
                            }

                            // A socket cannot be paused from here, but it says what the viewer has not taken yet.
                            if (state.ours.bufferedAmount > MAX_UNREAD || !this.canPass(payload.length + MESSAGE_COST)) {
                                giveUp(1009, "too large");

                                return true;
                            }

                            if (message !== undefined) {
                                state.ours.send(type === "text" ? text(message) : message);
                            }

                            incoming.give(payload.length);
                            this.send("credit", id, creditPayload(payload.length));

                            return true;
                        }
                        case "close": {
                            const { code, reason } = readClose(payload);

                            finish(code, reason);

                            return true;
                        }
                        case "credit": {
                            return outgoing.grant(readNumber(payload));
                        }
                        case "head": {
                            const head = readAnswer(payload);

                            if (head === undefined || state.ours !== undefined) {
                                return false;
                            }

                            if (head.status === 101) {
                                accept(head);
                            } else {
                                // The server answered the upgrade like a request. Its body is not worth a stream.
                                resolve(head);
                                giveUp(1000, "");
                            }

                            return true;
                        }
                        case "reset": {
                            finish(1011, "");

                            return true;
                        }
                        default: {
                            return false;
                        }
                    }
                },
                gone: () => finish(1012, ""),
            });

            // A viewer who leaves before the server has answered does not keep one of the few places.
            signal.addEventListener("abort", () => {
                if (state.ours === undefined) {
                    giveUp(1001, "");
                }
            });

            const head = signal.aborted ? undefined : headPayload(open);

            if (head === undefined) {
                finish(1000, "");
            } else {
                this.send("open", id, head);
            }
        });
    }

    /** Ends the connection and everything on it. */
    public end(code: number, reason: string): void {
        if (this.isOver) {
            return;
        }

        this.isOver = true;

        for (const stream of this.streams.values()) {
            stream.gone();
        }

        this.streams.clear();

        try {
            this.socket.close(code, reason);
        } catch {
            // It is closed already.
        }

        this.onOver();
    }

    private deliver({ payload, stream, type }: Frame): boolean {
        if (type === "ping") {
            const now = Date.now();

            if (now >= this.pings.from + 60_000) {
                Object.assign(this.pings, { count: 0, from: now });
            }

            this.pings.count += 1;
            this.send("pong", 0);

            return this.pings.count <= MAX_PINGS_PER_MINUTE;
        }

        // What still comes for a stream that was given up is nobody's.
        return type === "pong" || type === "open" ? type === "pong" : (this.streams.get(stream)?.frame(type, payload) ?? true);
    }

    private send(type: FrameType, stream: number, payload?: Uint8Array): void {
        if (this.isOver) {
            return;
        }

        try {
            this.socket.send(encodeFrame(type, stream, payload));
        } catch {
            this.end(1011, "");
        }
    }

    /** Sends a request's body as fast as the computer takes it. False when it is larger than a preview carries. */
    private async sendBody(id: number, body: ReadableStream<Uint8Array>, outgoing: SendWindow): Promise<boolean> {
        const reader = body.getReader();
        let sent = 0;

        try {
            for (;;) {
                const { done, value } = await reader.read();

                if (done) {
                    this.send("end", id);

                    return true;
                }

                sent += value.length;

                if (sent > MAX_REQUEST_BYTES || !this.canPass(value.length)) {
                    return false;
                }

                let from = 0;

                while (from < value.length) {
                    const taken = await outgoing.take(Math.min(value.length - from, CHUNK_BYTES));

                    // Answered, or given up, before all of it was read.
                    if (taken === 0) {
                        return true;
                    }

                    this.send("data", id, value.subarray(from, from + taken));
                    from += taken;
                }
            }
        } finally {
            reader.cancel().catch(() => {});
        }
    }
}

export const headerValue = (headers: HeaderList, wanted: string): string | undefined => headers.find(([name]) => name.toLowerCase() === wanted)?.[1];

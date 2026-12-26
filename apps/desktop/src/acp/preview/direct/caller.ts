/**
 * The end of a direct connection that looks at a page: it turns the requests and WebSockets of this computer's preview window into streams of frames, and the
 * frames that come back into answers. What the relay does for a browser (`services/preview-relay/src/tunnel.ts`), for a window here.
 *
 * The other side is the person's own computer, but what it passes on is a page's: every size and every order is checked, and each side sends only what the
 * other has room for.
 */
import type { AnswerHead, Frame, FrameType, OpenHead, ResetCode } from "@neore/preview-wire/frames";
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

import type { Link } from "../link";

/** Without a word for this long the connection is taken for dead. The other side says it is there every 15 seconds. */
const SILENT_MS = 40_000;
/** While a request waits for an answer the other side is asked after a shorter silence, and has as long again to say that it is there. */
const ASK_MS = 4000;
const WATCH_MS = 2000;

/** Where an answer goes. */
export interface AnswerSink {
    end: () => void;
    /** It broke off, or never began. */
    fail: (code: ResetCode) => void;
    head: (head: AnswerHead) => void;
    /** Resolves when there is room for more. Rejects when nobody wants it any more. */
    write: (bytes: Uint8Array) => Promise<void>;
}

/** One end of a WebSocket here. */
export interface SocketSink {
    close: (code: number, reason: string) => void;
    fail: (code: ResetCode) => void;
    /** Resolves when it has been taken. */
    message: (message: Uint8Array, isBinary: boolean) => Promise<void>;
    open: (head: AnswerHead) => void;
}

export interface OpenRequest {
    /** Nobody waits for the answer any more. */
    cancel: () => void;
}

export interface OpenSocket {
    close: (code: number, reason: string) => void;
    /** Resolves when there is room for the next message. */
    send: (message: Uint8Array, isBinary: boolean) => Promise<void>;
}

interface Stream {
    frame: (type: FrameType, payload: Uint8Array) => boolean;
    gone: () => void;
}

/** Waits until so many bytes may go. False when the stream is over. */
const pay = async (outgoing: SendWindow, bytes: number): Promise<boolean> => {
    let paid = 0;

    while (paid < bytes) {
        // eslint-disable-next-line no-await-in-loop -- as the other side has room for more
        const taken = await outgoing.take(bytes - paid);

        if (taken === 0) {
            return false;
        }

        paid += taken;
    }

    return true;
};

export class Caller {
    private askedAt = 0;

    private heardAt = Date.now();

    private isOver = false;

    private nextStream = 1;

    private readonly streams = new Map<number, Stream>();

    /** Those without an answer yet. An open WebSocket, or an answer that has begun, may be silent for as long as it likes. */
    private readonly waiting = new Set<number>();

    private readonly watch: NodeJS.Timeout;

    public constructor(
        private readonly link: Link,
        /** Told once, when the connection is over and this did not end it. */
        private readonly onOver: () => void,
    ) {
        this.watch = setInterval(() => {
            const now = Date.now();
            const silence = now - this.heardAt;
            const hasAsked = this.askedAt > this.heardAt;

            if (silence > SILENT_MS || (hasAsked && now - this.askedAt > ASK_MS)) {
                this.end(true);
            } else if (!hasAsked && this.waiting.size > 0 && silence > ASK_MS) {
                // The network may have gone without a word.
                this.askedAt = now;
                this.send("ping", 0);
            }
        }, WATCH_MS);
        this.watch.unref();
        link.onMessage((message) => {
            this.heardAt = Date.now();

            const frame = decodeFrame(message);

            if (frame === undefined || !this.deliver(frame)) {
                this.end(true);
            }
        });
        link.onClose(() => this.end(true));
    }

    public close(): void {
        this.end(false);
    }

    /** One request. `body` is what follows it, or null. */
    public request(open: OpenHead, body: AsyncIterable<Uint8Array> | null, answer: AnswerSink): OpenRequest {
        const outgoing = new SendWindow();
        const incoming = new ReceiveWindow();
        const state = { hasAnswered: false, received: 0, writing: Promise.resolve() };
        const id = this.nextStream;

        this.nextStream += 1;

        const finish = (): boolean => this.finish(id, timer, outgoing);
        const fail = (code: ResetCode, isOurs: boolean): void => {
            if (!finish()) {
                return;
            }

            if (isOurs) {
                this.send("reset", id, resetPayload(code));
            }

            answer.fail(code);
        };
        const timer = setTimeout(fail, ANSWER_MS, RESET.failed, true);
        const passOn = async (bytes: Uint8Array): Promise<void> => {
            try {
                await answer.write(bytes);
            } catch {
                fail(RESET.gone, true);

                return;
            }

            if (this.streams.has(id)) {
                incoming.give(bytes.length);
                this.send("credit", id, creditPayload(bytes.length));
            }
        };

        this.waiting.add(id);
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

                        if (state.received > MAX_RESPONSE_BYTES) {
                            fail(RESET.tooLarge, true);

                            return true;
                        }

                        const bytes = Uint8Array.from(payload);

                        // eslint-disable-next-line unicorn/prefer-await -- a queue: each piece goes after the one before
                        state.writing = state.writing.then(async () => await passOn(bytes));

                        return true;
                    }
                    case "end": {
                        if (!state.hasAnswered) {
                            return false;
                        }

                        finish();
                        // eslint-disable-next-line unicorn/prefer-await -- as above
                        state.writing.then(answer.end).catch(() => {});

                        return true;
                    }
                    case "head": {
                        const head = readAnswer(payload);

                        if (head === undefined || state.hasAnswered || head.status < 200) {
                            return false;
                        }

                        state.hasAnswered = true;
                        this.waiting.delete(id);
                        clearTimeout(timer);
                        answer.head(head);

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

        const head = this.isOver ? undefined : headPayload(open);

        if (head === undefined) {
            fail(RESET.tooLarge, false);
        } else {
            this.send("open", id, head);

            if (body !== null) {
                void this.sendBody(id, body, outgoing, (code) => fail(code, true));
            }
        }

        return { cancel: () => fail(RESET.gone, true) };
    }

    /** One WebSocket. */
    public connect(open: OpenHead, sink: SocketSink): OpenSocket {
        const outgoing = new SendWindow();
        const incoming = new ReceiveWindow();
        const joiner = new MessageJoiner(MAX_MESSAGE_BYTES);
        const state = { isOpen: false, passing: Promise.resolve(), sending: Promise.resolve() };
        const id = this.nextStream;

        this.nextStream += 1;

        const finish = (): boolean => this.finish(id, timer, outgoing);
        const fail = (code: ResetCode, isOurs: boolean): void => {
            if (!finish()) {
                return;
            }

            if (isOurs) {
                this.send("reset", id, resetPayload(code));
            }

            sink.fail(code);
        };
        const timer = setTimeout(fail, ANSWER_MS, RESET.failed, true);
        const give = (bytes: number): void => {
            if (!this.streams.has(id)) {
                return;
            }

            incoming.give(bytes);
            this.send("credit", id, creditPayload(bytes));
        };

        this.waiting.add(id);
        this.streams.set(id, {
            frame: (type, payload) => {
                switch (type) {
                    case "binary":
                    case "text": {
                        const message = joiner.add(type, payload);

                        if (message === false || !state.isOpen || !incoming.take(payload.length)) {
                            return false;
                        }

                        const { length } = payload;

                        if (message === undefined) {
                            give(length);
                        } else {
                            // eslint-disable-next-line unicorn/prefer-await -- a queue: each message goes after the one before
                            state.passing = state.passing
                                .then(async () => {
                                    await sink.message(message, type === "binary");
                                    give(length);

                                    return undefined;
                                })
                                // A sink that refused a message ends the stream; the queue goes on, so what waits behind it and the close are not lost.
                                .catch(() => {
                                    fail(RESET.failed, true);
                                });
                        }

                        return true;
                    }
                    case "close": {
                        const { code, reason } = readClose(payload);
                        // What the server said last goes first.
                        const closeAfter = async (): Promise<void> => {
                            // `passing` never rejects: a message the sink refused is caught where it is queued.
                            await state.passing;
                            sink.close(code, reason);
                        };

                        finish();
                        void closeAfter();

                        return true;
                    }
                    case "credit": {
                        return outgoing.grant(readNumber(payload));
                    }
                    case "head": {
                        const head = readAnswer(payload);

                        if (head === undefined || state.isOpen) {
                            return false;
                        }

                        clearTimeout(timer);
                        state.isOpen = head.status === 101;
                        this.waiting.delete(id);

                        if (!state.isOpen) {
                            finish();
                        }

                        sink.open(head);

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

        const head = this.isOver ? undefined : headPayload(open);

        if (head === undefined) {
            fail(RESET.tooLarge, false);
        } else {
            this.send("open", id, head);
        }

        const sendMessage = async (message: Uint8Array, isBinary: boolean): Promise<void> => {
            for (const piece of messagePieces(message)) {
                // eslint-disable-next-line no-await-in-loop -- in order, as the other side has room for more
                if (!(await pay(outgoing, piece.length))) {
                    return;
                }

                this.send(isBinary ? "binary" : "text", id, piece);
            }
        };

        return {
            close: (code, reason) => {
                if (finish()) {
                    this.send("close", id, closePayload(code, reason));
                }
            },
            send: async (message, isBinary) => {
                // eslint-disable-next-line unicorn/prefer-await -- a queue: each message goes after the one before
                state.sending = state.sending.then(async () => await sendMessage(message, isBinary));
                await state.sending;
            },
        };
    }

    /**
     * Sends what follows the head of a request. The other side may answer before it has all of it: what is left is then read and dropped, because leaving the
     * loop would end the window's connection, and the answer with it.
     */
    private async sendBody(id: number, body: AsyncIterable<Uint8Array>, outgoing: SendWindow, fail: (code: ResetCode) => void): Promise<void> {
        let sent = 0;

        try {
            for await (const chunk of body) {
                if (!this.streams.has(id)) {
                    continue;
                }

                sent += chunk.length;

                if (sent > MAX_REQUEST_BYTES) {
                    fail(RESET.tooLarge);

                    continue;
                }

                await this.sendChunk(id, chunk, outgoing);
            }

            if (this.streams.has(id)) {
                this.send("end", id);
            }
        } catch {
            // The window stopped sending.
            fail(RESET.gone);
        }
    }

    /** Sends one chunk of a body in order, as the other side has room for more. Stops when the stream is over. */
    private async sendChunk(id: number, chunk: Uint8Array, outgoing: SendWindow): Promise<void> {
        let from = 0;

        while (from < chunk.length) {
            // eslint-disable-next-line no-await-in-loop -- in order
            const taken = await outgoing.take(Math.min(chunk.length - from, CHUNK_BYTES));

            if (taken === 0) {
                return;
            }

            this.send("data", id, chunk.subarray(from, from + taken));
            from += taken;
        }
    }

    /** Forgets a stream. False when it was over already. */
    private finish(id: number, timer: NodeJS.Timeout, outgoing: SendWindow): boolean {
        clearTimeout(timer);
        outgoing.close();
        this.waiting.delete(id);

        return this.streams.delete(id);
    }

    private send(type: FrameType, stream: number, payload?: Uint8Array): void {
        if (!this.isOver && this.link.isOpen) {
            this.link.send(encodeFrame(type, stream, payload));
        }
    }

    private deliver({ payload, stream, type }: Frame): boolean {
        if (type === "ping") {
            this.send("pong", 0);

            return true;
        }

        // What still comes for a stream that is over is nobody's.
        return type !== "open" && (this.streams.get(stream)?.frame(type, payload) ?? true);
    }

    private end(isLost: boolean): void {
        if (this.isOver) {
            return;
        }

        this.isOver = true;
        clearInterval(this.watch);
        this.link.close();

        for (const stream of this.streams.values()) {
            stream.gone();
        }

        this.streams.clear();

        if (isLost) {
            this.onOver();
        }
    }
}

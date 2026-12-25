/**
 * A direct connection between two computers as a link for a tunnel: TCP, the handshake (`noise.ts`), and then records of a length (2 bytes) and that many
 * encrypted bytes. A message larger than a record travels in several; the first byte of each says whether another one follows.
 *
 * Until the other side has shown that it holds the share's key it is nobody: it gets no word, little time and little room.
 */
import type { Socket } from "node:net";
import net from "node:net";

import type { Link } from "../link";
import { LOST } from "../link";
import { TAG_BYTES } from "./cipher";
import type { Channel } from "./noise";
import { initiate, KEY_BYTES, MAX_MESSAGE, respond } from "./noise";

export const HANDSHAKE_MS = 5000;
/** The largest message a tunnel sends, and some. */
const MAX_WHOLE = 512 * 1024;
const LENGTH_BYTES = 2;
const MAX_PIECE = MAX_MESSAGE - TAG_BYTES - 1;
const LAST = 0;
const MORE = 1;
/** Records taken before the app gets its turn. */
const MAX_AT_ONCE = 16;

/** What both sides mix in first: a connection for one share is none for another, nor for another version of this. */
export const prologueOf = (share: string): Buffer => Buffer.from(`neore-direct-1:${share}`);

const record = (content: Uint8Array): Buffer => {
    const length = Buffer.alloc(LENGTH_BYTES);

    length.writeUInt16BE(content.length);

    return Buffer.concat([length, content]);
};

/** Takes whole records out of what arrives. */
class Records {
    private held: Buffer = Buffer.alloc(0);

    public add(bytes: Uint8Array): void {
        this.held = Buffer.concat([this.held, bytes]);
    }

    public next(limit = MAX_MESSAGE): Buffer | undefined {
        if (this.held.length < LENGTH_BYTES) {
            return undefined;
        }

        const length = this.held.readUInt16BE();

        if (length > limit) {
            throw new RangeError("direct: the record is too long");
        }

        const end = LENGTH_BYTES + length;

        if (this.held.length < end) {
            return undefined;
        }

        const found = this.held.subarray(LENGTH_BYTES, end);

        this.held = this.held.subarray(end);

        return found;
    }
}

/** Runs one side of the handshake. The socket is destroyed when it does not succeed in time. */
const shakeHands = async <Result>(
    socket: Socket,
    records: Records,
    work: (say: (message: Uint8Array) => void, hear: () => Promise<Buffer>) => Promise<Result>,
): Promise<Result> => {
    let onData = (_bytes: Buffer): void => {};
    let onEnd = (): void => {};

    const isGone = new Promise<never>((_resolve, reject) => {
        onEnd = () => reject(new Error("direct: no connection"));
    });
    const timer = setTimeout(onEnd, HANDSHAKE_MS);
    const hear = async (): Promise<Buffer> =>
        await new Promise((resolve, reject) => {
            const look = (): void => {
                try {
                    // One message of the handshake, which carries nothing beside its key.
                    const found = records.next(KEY_BYTES + TAG_BYTES);

                    if (found !== undefined) {
                        socket.pause();
                        resolve(found);
                    }
                } catch (error) {
                    reject(error instanceof Error ? error : new Error("the handshake failed", { cause: error }));
                }
            };

            onData = (bytes) => {
                records.add(bytes);
                look();
            };
            look();
            socket.resume();
        });
    const listen = (bytes: Buffer): void => onData(bytes);

    socket.on("data", listen);
    socket.on("close", onEnd);
    socket.on("error", onEnd);

    try {
        return await Promise.race([work((message) => socket.write(record(message)), hear), isGone]);
    } catch (error) {
        socket.destroy();

        throw error;
    } finally {
        clearTimeout(timer);
        socket.off("data", listen);
        socket.off("close", onEnd);
        socket.off("error", onEnd);
        // Something always listens: an error nobody hears ends the app.
        socket.on("error", () => {});
    }
};

const linkOver = (socket: Socket, records: Records, { receive, send }: Channel): Link => {
    const listeners = { close: [] as ((code: number) => void)[], message: undefined as ((message: Uint8Array) => void) | undefined };
    const state = { isOver: false, isTaking: false, pieces: [] as Buffer[], size: 0 };

    const over = (): void => {
        if (state.isOver) {
            return;
        }

        state.isOver = true;
        state.pieces = [];
        socket.destroy();

        for (const listener of listeners.close) {
            listener(LOST);
        }
    };

    /** Takes one record; false when none is whole yet. */
    const takeOne = (): boolean => {
        const found = records.next();

        if (found === undefined) {
            return false;
        }

        const plaintext = receive.decrypt(found);
        const [kind] = plaintext;

        if (kind !== LAST && kind !== MORE) {
            throw new TypeError("direct: no such record");
        }

        state.pieces.push(plaintext.subarray(1));
        state.size += plaintext.length;

        if (state.size > MAX_WHOLE) {
            throw new RangeError("direct: the message is too long");
        }

        if (kind === LAST) {
            const [only = Buffer.alloc(0), ...rest] = state.pieces;
            const message = rest.length === 0 ? only : Buffer.concat(state.pieces);

            state.pieces = [];
            state.size = 0;
            listeners.message?.(message);
        }

        return true;
    };

    /** A few records, then the rest of the app has its turn, and the socket waits meanwhile. */
    const take = (): void => {
        if (state.isTaking || state.isOver || listeners.message === undefined) {
            return;
        }

        try {
            for (let count = 0; count < MAX_AT_ONCE; count += 1) {
                if (state.isOver) {
                    return;
                }

                if (!takeOne()) {
                    socket.resume();

                    return;
                }
            }
        } catch {
            // Not the next message of the other side as it wrote it: nothing after it can be trusted.
            over();

            return;
        }

        state.isTaking = true;
        socket.pause();
        setImmediate(() => {
            state.isTaking = false;
            take();
        });
    };

    socket.on("data", (bytes: Buffer) => {
        records.add(bytes);
        take();
    });
    socket.on("close", over);
    socket.on("error", over);

    return {
        get bufferedAmount() {
            return socket.writableLength;
        },
        close: () => {
            state.isOver = true;
            state.pieces = [];
            socket.destroy();
        },
        get isOpen() {
            return !state.isOver;
        },
        onClose: (listener) => {
            listeners.close.push(listener);
        },
        onMessage: (listener) => {
            listeners.message = listener;
            take();
            socket.resume();
        },
        onOpen: (listener) => listener(),
        send: (message) => {
            if (state.isOver) {
                return;
            }

            let from = 0;

            do {
                const piece = message.subarray(from, from + MAX_PIECE);

                from += piece.length;

                const mark = from < message.length ? MORE : LAST;
                const sealed = send.encrypt(Buffer.concat([Buffer.of(mark), piece]));

                socket.write(record(sealed));
            } while (from < message.length);
        },
    };
};

/** Connects to the computer that shares. Rejects when it is not there, or is not the one that holds the key. `signal` gives up the attempt, not the connection. */
export const connectDirect = async ({ address, key, port, share }: { address: string; key: Uint8Array; port: number; share: string }, signal: AbortSignal): Promise<Link> => {
    const socket = net.connect({ host: address, noDelay: true, port });
    const records = new Records();
    const giveUp = (): void => {
        socket.destroy();
    };

    socket.pause();
    signal.addEventListener("abort", giveUp);

    if (signal.aborted) {
        giveUp();
    }

    try {
        const channel = await shakeHands(socket, records, async (say, hear) => {
            const { finish, first } = initiate(key, prologueOf(share));

            say(first);

            const agreed = finish(await hear());

            // The first message could be somebody's recording of it. This one shows that whoever sent it holds the keys of this connection.
            say(agreed.send.encrypt(Buffer.of(LAST)));

            return agreed;
        });

        return linkOver(socket, records, channel);
    } finally {
        signal.removeEventListener("abort", giveUp);
    }
};

/** Answers a computer that connects. Rejects, and has said nothing, when it does not hold the key. */
export const acceptDirect = async (socket: Socket, { key, share }: { key: Uint8Array; share: string }): Promise<Link> => {
    const records = new Records();

    socket.setNoDelay(true);
    socket.pause();

    const channel = await shakeHands(socket, records, async (say, hear) => {
        const { answer, ...connected } = respond(key, prologueOf(share), await hear());

        say(answer);

        const proof = connected.receive.decrypt(await hear());

        if (proof.length !== 1 || proof[0] !== LAST) {
            throw new TypeError("direct: no such record");
        }

        return connected;
    });

    return linkOver(socket, records, channel);
};

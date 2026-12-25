/**
 * The frames on the WebSocket between a computer and the relay. Every message is one frame: a type (1 byte), a stream number (4 bytes, big
 * endian, chosen by the relay) and a payload. A stream is one request with its answer, or one WebSocket of a viewer.
 *
 * Bytes of a stream are sent only against credit the other side gave, so a slow reader stops the sender and fills nobody's memory. What does
 * not decode ends the whole connection: neither side guesses what a broken peer meant.
 */
import { MAX_HEAD_BYTES, MAX_HEADERS, MAX_TARGET_CHARS } from "./limits";

const TYPES = ["open", "head", "data", "end", "reset", "credit", "text", "binary", "close", "ping", "pong"] as const;

export type FrameType = (typeof TYPES)[number];

export interface Frame {
    payload: Uint8Array;
    stream: number;
    type: FrameType;
}

/** What a stream may send before the first credit arrives. */
export const INITIAL_CREDIT = 256 * 1024;
/** The most bytes of a body or a message in one frame. A head may be larger. */
export const CHUNK_BYTES = 64 * 1024;

const HEADER_BYTES = 5;
const MAX_PAYLOAD_BYTES = MAX_HEAD_BYTES;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const encodeFrame = (type: FrameType, stream: number, payload: Uint8Array = new Uint8Array()): Uint8Array<ArrayBuffer> => {
    const bytes = new Uint8Array(HEADER_BYTES + payload.length);

    bytes[0] = TYPES.indexOf(type) + 1;
    new DataView(bytes.buffer).setUint32(1, stream);
    bytes.set(payload, HEADER_BYTES);

    return bytes;
};

/** The frame in one message, or undefined for anything that is not exactly one. */
export const decodeFrame = (message: unknown): Frame | undefined => {
    if (!(message instanceof ArrayBuffer) && !ArrayBuffer.isView(message)) {
        return undefined;
    }

    const bytes = message instanceof ArrayBuffer ? new Uint8Array(message) : new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
    const type = TYPES[(bytes[0] ?? 0) - 1];

    if (type === undefined || bytes.length < HEADER_BYTES || bytes.length > HEADER_BYTES + MAX_PAYLOAD_BYTES) {
        return undefined;
    }

    return { payload: bytes.subarray(HEADER_BYTES), stream: new DataView(bytes.buffer, bytes.byteOffset).getUint32(1), type };
};

export type HeaderList = [name: string, value: string][];

/** The start of a stream, from the relay. */
export interface OpenHead {
    /** Whether a body follows: `data` frames and an `end`. */
    body: boolean;
    headers: HeaderList;
    kind: "http" | "ws";
    method: string;
    /** The path and query, from its first slash. Never a scheme, a host or a port: the computer knows the one server this goes to. */
    path: string;
}

/** The start of the answer, from the computer. A WebSocket that was accepted has the status 101. */
export interface AnswerHead {
    headers: HeaderList;
    status: number;
}

/** Why a stream was given up. */
export const RESET = { busy: 4, failed: 1, gone: 2, tooLarge: 3 } as const;

export type ResetCode = (typeof RESET)[keyof typeof RESET];

const HEADER_NAME = /^[!#$%&'*+\-.^`|~\w]{1,256}$/u;
// The octets of a header value (RFC 9110, 5.5), as Latin-1: no control character but the tab.
const HEADER_VALUE = /^[\t\u{20}-\u{7E}\u{80}-\u{FF}]*$/u;
const METHOD = /^[A-Z]{1,20}$/u;
const TARGET = /^\/(?!\/)[\u{21}-\u{7E}]*$/u;

const isHeader = (entry: unknown): entry is HeaderList[number] =>
    Array.isArray(entry) &&
    entry.length === 2 &&
    typeof entry[0] === "string" &&
    HEADER_NAME.test(entry[0]) &&
    typeof entry[1] === "string" &&
    HEADER_VALUE.test(entry[1]);

const isHeaderList = (value: unknown): value is HeaderList => Array.isArray(value) && value.length <= MAX_HEADERS && value.every((entry) => isHeader(entry));

/** The headers that can travel. A page may set one that cannot (text outside Latin-1): it is left out rather than break the connection. */
export const sendableHeaders = (headers: HeaderList): HeaderList => headers.filter((entry) => isHeader(entry)).slice(0, MAX_HEADERS);

/** One request to this server alone: a path, not `//host/…`, not a whole address. */
export const isTarget = (path: unknown): path is string => typeof path === "string" && path.length <= MAX_TARGET_CHARS && TARGET.test(path);

/** `CONNECT` and `TRACE` are requests to a proxy or about the connection, not to a page. */
export const isMethod = (method: unknown): method is string => typeof method === "string" && METHOD.test(method) && method !== "CONNECT" && method !== "TRACE";

const parse = (payload: Uint8Array): Record<string, unknown> | undefined => {
    try {
        const value: unknown = JSON.parse(decoder.decode(payload));

        return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
};

export const readOpen = (payload: Uint8Array): OpenHead | undefined => {
    const { body, headers, kind, method, path } = parse(payload) ?? {};

    if (typeof body !== "boolean" || !isHeaderList(headers) || (kind !== "http" && kind !== "ws") || !isMethod(method) || !isTarget(path)) {
        return undefined;
    }

    return { body, headers, kind, method, path };
};

export const readAnswer = (payload: Uint8Array): AnswerHead | undefined => {
    const { headers, status } = parse(payload) ?? {};

    if (!isHeaderList(headers) || typeof status !== "number" || !Number.isInteger(status) || status < 101 || status > 599) {
        return undefined;
    }

    return { headers, status };
};

/** A head as a payload, or undefined when it is larger than either side takes. */
export const headPayload = (head: AnswerHead | OpenHead): Uint8Array | undefined => {
    const payload = encoder.encode(JSON.stringify(head));

    return payload.length > MAX_HEAD_BYTES ? undefined : payload;
};

const numberPayload = (value: number): Uint8Array => {
    const bytes = new Uint8Array(4);

    new DataView(bytes.buffer).setUint32(0, value);

    return bytes;
};

export const creditPayload = numberPayload;
export const resetPayload = (code: ResetCode): Uint8Array => numberPayload(code);

/** The number in a `credit` or `reset` frame. */
export const readNumber = (payload: Uint8Array): number | undefined =>
    payload.length === 4 ? new DataView(payload.buffer, payload.byteOffset).getUint32(0) : undefined;

/** The end of a viewer's WebSocket, or of the server's: a code a program may send, and a short reason. */
export const closePayload = (code: number, reason: string): Uint8Array => encoder.encode(JSON.stringify({ code, reason: reason.slice(0, 100) }));

export const readClose = (payload: Uint8Array): { code: number; reason: string } => {
    const { code, reason } = parse(payload) ?? {};
    const mayBeSent = typeof code === "number" && (code === 1000 || (code >= 3000 && code <= 4999));

    return { code: mayBeSent ? code : 1000, reason: typeof reason === "string" ? reason.slice(0, 30) : "" };
};

/** One message of a WebSocket as payloads: the first byte says whether it is the last piece. */
export const messagePieces = (message: Uint8Array): Uint8Array[] => {
    const pieces: Uint8Array[] = [];
    let from = 0;

    do {
        const part = message.subarray(from, from + CHUNK_BYTES);
        const piece = new Uint8Array(part.length + 1);

        from += part.length;
        piece[0] = from >= message.length ? 1 : 0;
        piece.set(part, 1);
        pieces.push(piece);
    } while (from < message.length);

    return pieces;
};

/** Puts the pieces of one message together again. */
export class MessageJoiner {
    private length = 0;

    private parts: Uint8Array[] = [];

    private type: FrameType | undefined;

    public constructor(private readonly maxBytes: number) {}

    /**
     * The whole message with its last piece, undefined before that, `false` for what is no message: too long, two mixed together, or in pieces that
     * are not full. Each piece costs memory of its own, so a million empty ones are no message either.
     */
    public add(type: "binary" | "text", piece: Uint8Array): Uint8Array | false | undefined {
        const isLast = piece[0] === 1;

        this.length += piece.length - 1;

        if (
            piece.length === 0 ||
            piece.length > CHUNK_BYTES + 1 ||
            (!isLast && piece.length !== CHUNK_BYTES + 1) ||
            this.length > this.maxBytes ||
            (this.type !== undefined && this.type !== type)
        ) {
            return false;
        }

        this.type = type;
        // A copy: the message the piece came in would otherwise stay in memory whole.
        this.parts.push(piece.slice(1));

        if (!isLast) {
            return undefined;
        }

        const message = new Uint8Array(this.length);
        let at = 0;

        for (const part of this.parts) {
            message.set(part, at);
            at += part.length;
        }

        this.length = 0;
        this.parts = [];
        this.type = undefined;

        return message;
    }
}

/** What one side may still send in a stream. */
export class SendWindow {
    private isClosed = false;

    private left = INITIAL_CREDIT;

    private wake: (() => void) | undefined;

    /** Waits for credit and takes up to `wanted` bytes of it. 0 when the stream is over. One caller at a time. */
    public async take(wanted: number): Promise<number> {
        while (this.left === 0 && !this.isClosed) {
            // eslint-disable-next-line no-await-in-loop -- until credit comes
            await new Promise<void>((resolve) => {
                this.wake = resolve;
            });
        }

        if (this.isClosed) {
            return 0;
        }

        const taken = Math.min(this.left, wanted);

        this.left -= taken;

        return taken;
    }

    /** Takes credit. False for more than was ever used up: a side that gives without end would have this one send without end. */
    public grant(bytes: number | undefined): boolean {
        if (bytes === undefined || bytes === 0 || this.left + bytes > INITIAL_CREDIT) {
            return false;
        }

        this.left += bytes;
        this.wake?.();
        this.wake = undefined;

        return true;
    }

    public close(): void {
        this.isClosed = true;
        this.wake?.();
        this.wake = undefined;
    }
}

/** What the other side may still send in a stream: more than that breaks the agreement, and memory with it. */
export class ReceiveWindow {
    private left = INITIAL_CREDIT;

    /** Counts what arrived. False when it was more than allowed. */
    public take(bytes: number): boolean {
        this.left -= bytes;

        return this.left >= 0;
    }

    /** Allows as many bytes again, once they were handed on. */
    public give(bytes: number): void {
        this.left += bytes;
    }
}

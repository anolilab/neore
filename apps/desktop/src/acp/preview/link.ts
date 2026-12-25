/** What a tunnel runs over: whole messages, both ways, until it is over. The relay's WebSocket and a direct connection (`direct/secure-link.ts`) are both one. */
import type { RawData, WebSocket } from "ws";

export interface Link {
    /** What was sent and has not left yet. */
    readonly bufferedAmount: number;
    /** Ends it at once, and says nothing. */
    close: () => void;
    readonly isOpen: boolean;
    /** Told once when it is over, with the WebSocket's close code or `LOST`. */
    onClose: (listener: (code: number) => void) => void;
    /** Told of each message, one at a time: a sender of thousands does not hold up the app. A copy is the listener's to make. */
    onMessage: (listener: (message: Uint8Array) => void) => void;
    onOpen: (listener: () => void) => void;
    send: (message: Uint8Array) => void;
}

/** The relay's own word that the share is over for good (`services/preview-relay/src/share.ts`). */
export const ENDED = 4001;
/** A connection that was lost, or never made. */
export const LOST = 1006;

export const bytesOf = (data: RawData): Uint8Array => {
    if (Array.isArray(data)) {
        return Buffer.concat(data);
    }

    return data instanceof ArrayBuffer ? new Uint8Array(data) : data;
};

export const webSocketLink = (socket: WebSocket): Link => {
    const over = { isOver: false };
    const listeners: ((code: number) => void)[] = [];
    const end = (code: number): void => {
        if (over.isOver) {
            return;
        }

        over.isOver = true;

        for (const listener of listeners) {
            listener(code);
        }
    };

    socket.on("close", (code) => end(code));
    socket.on("error", () => end(LOST));
    // A ticket is fresh when it is used, so one that is refused is for a share the relay no longer has.
    socket.on("unexpected-response", (_call, answer) => end(answer.statusCode === 401 ? ENDED : LOST));

    return {
        get bufferedAmount() {
            return socket.bufferedAmount;
        },
        close: () => {
            over.isOver = true;
            socket.terminate();
        },
        get isOpen() {
            return socket.readyState === socket.OPEN;
        },
        onClose: (listener) => {
            listeners.push(listener);
        },
        onMessage: (listener) => {
            socket.on("message", (data, isBinary) => {
                // The relay sends no text: the tunnel takes an empty message for what it is, no frame.
                listener(isBinary ? bytesOf(data) : new Uint8Array());
            });
        },
        onOpen: (listener) => {
            socket.on("open", listener);
        },
        send: (message) => socket.send(message),
    };
};

import { Transform } from "node:stream";

/** A stream carried more bytes than its reader takes. */
export class TooLargeError extends Error {
    public constructor() {
        super("The download is larger than allowed.");
        this.name = "TooLargeError";
    }
}

/** Passes a stream through and fails it with `TooLargeError` once more than `max` bytes have arrived. */
export const countBytes = (max: number): Transform => {
    let received = 0;

    return new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            received += chunk.length;

            callback(received > max ? new TooLargeError() : undefined, chunk);
        },
    });
};

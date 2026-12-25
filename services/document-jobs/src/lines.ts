/** A line longer than the cap the reader was given. */
export class LineTooLongError extends Error {
    public constructor() {
        super("An event line is longer than the cap");
        this.name = "LineTooLongError";
    }
}

const NEWLINE = 0x0a;

const join = (chunks: Uint8Array[], length: number): Uint8Array => {
    if (chunks.length === 1) {
        return chunks[0] as Uint8Array;
    }

    const line = new Uint8Array(length);
    let at = 0;

    for (const chunk of chunks) {
        line.set(chunk, at);
        at += chunk.length;
    }

    return line;
};

/**
 * The lines of an NDJSON stream as bytes, without their newline, so a caller can store a line before it decodes it. A
 * line is yielded once it is whole: the end of a stream that stops mid-line (a killed container) is dropped. A line
 * that grows past `maxBytes` before its newline throws, so one event cannot take the isolate's memory.
 */
export async function* readLines(body: ReadableStream<Uint8Array>, maxBytes: number, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    const reader = body.getReader();

    // A stream that has gone silent is cancelled here, not left to the fetch: the read in flight then ends at once.
    signal?.addEventListener(
        "abort",
        () => {
            reader.cancel().catch(() => {});
        },
        { once: true },
    );

    let pending: Uint8Array[] = [];
    let pendingLength = 0;

    try {
        for (;;) {
            const { done, value } = await reader.read();

            if (done) {
                return;
            }

            let start = 0;
            let newline = value.indexOf(NEWLINE, start);

            while (newline !== -1) {
                const tail = value.subarray(start, newline);

                if (pendingLength + tail.length > maxBytes) {
                    throw new LineTooLongError();
                }

                const line = pending.length === 0 ? tail : join([...pending, tail], pendingLength + tail.length);

                pending = [];
                pendingLength = 0;
                start = newline + 1;
                newline = value.indexOf(NEWLINE, start);

                if (line.length > 0) {
                    yield line;
                }
            }

            const rest = value.subarray(start);

            if (rest.length > 0) {
                pendingLength += rest.length;

                if (pendingLength > maxBytes) {
                    throw new LineTooLongError();
                }

                // The chunk's buffer may be reused by the stream: keep a copy of the part of a line that waits.
                // eslint-disable-next-line unicorn/prefer-spread -- a copy of the bytes, not an array
                pending.push(rest.slice());
            }
        }
    } finally {
        // Stops the transfer when the caller leaves early (a cancel, a stall, a bad event): the server sees the disconnect.
        await reader.cancel().catch(() => {});
    }
}

/** The most of an error answer the AI SDK gets from a person's own endpoint: it reads one whole, up to 2 GiB. */
export const MAX_ERROR_BYTES = 256 * 1024;

/** How long an error answer may take to arrive once its headers did; what came by then is the message. */
export const ERROR_BODY_DEADLINE_MS = 15_000;

/** The most an answer that is no error and no event stream may hold. The AI SDK reads it whole, up to 2 GiB, into the Worker's memory. */
export const MAX_ANSWER_BYTES = 32 * 1024 * 1024;

/** The most one event of an event stream may hold. A stream runs for the whole reply, so the limit is on an event, not on the stream. */
export const MAX_EVENT_BYTES = 16 * 1024 * 1024;

const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;

interface BodyLimit {
    /** Ends the body, with what came by then, when this long has passed since it started. */
    deadlineMs?: number;
    /** Counts the bytes since the last empty line, not all of them. */
    isEventStream?: boolean;
    maxBytes: number;
    /** What a body past `maxBytes` becomes: cut there, or a failed read. */
    overflow: "end" | "fail";
}

/**
 * What counts toward the limit of an event stream: the bytes since the last empty line. Given each chunk and the size with it added, answers
 * the size again, from the last empty line in the chunk on. A line ends at a line feed, a carriage return or both together.
 */
const eventSizeCounter = (): ((chunk: Uint8Array, size: number) => number) => {
    let lineLength = 0;
    let wasCarriageReturn = false;

    return (chunk, size) => {
        let counted = size;

        for (let index = 0; index < chunk.byteLength; index += 1) {
            const byte = chunk[index];
            // The line feed after a carriage return ends nothing more.
            const isLineEnd = byte === CARRIAGE_RETURN || (byte === LINE_FEED && !wasCarriageReturn);

            wasCarriageReturn = byte === CARRIAGE_RETURN;

            if (!isLineEnd) {
                lineLength += byte === LINE_FEED ? 0 : 1;
                continue;
            }

            // An empty line ends an event.
            counted = lineLength === 0 ? chunk.byteLength - index - 1 : counted;
            lineLength = 0;
        }

        return counted;
    };
};

/** Passes a body on until it breaks its limit. A stream is never held back: each chunk goes on as it arrives. */
const limitedBody = (body: ReadableStream<Uint8Array>, { deadlineMs, isEventStream, maxBytes, overflow }: BodyLimit): ReadableStream<Uint8Array> => {
    const reader = body.getReader();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired =
        deadlineMs === undefined
            ? undefined
            : new Promise<"expired">((resolve) => {
                  timer = setTimeout(resolve, deadlineMs, "expired");
              });
    const eventSizeOf = eventSizeCounter();
    let size = 0;

    // Not waited for: an upstream whose cancel never settles must not keep a read past its limit or deadline.
    const finish = (): void => {
        clearTimeout(timer);
        reader.cancel().catch(() => undefined);
    };

    return new ReadableStream<Uint8Array>({
        cancel: async (reason) => {
            clearTimeout(timer);
            await reader.cancel(reason);
        },
        pull: async (controller) => {
            const read = reader.read();

            read.catch(() => undefined);

            const next = await (expired ? Promise.race([read, expired]) : read);

            if (next === "expired") {
                finish();
                controller.close();

                return;
            }

            if (next.done) {
                clearTimeout(timer);
                controller.close();

                return;
            }

            const chunk = next.value;
            const before = size;

            size = isEventStream ? eventSizeOf(chunk, size + chunk.byteLength) : size + chunk.byteLength;

            if (size <= maxBytes) {
                controller.enqueue(chunk);

                return;
            }

            finish();

            if (overflow === "fail") {
                controller.error(new Error("The endpoint's answer is too large"));

                return;
            }

            if (maxBytes > before) {
                controller.enqueue(chunk.subarray(0, maxBytes - before));
            }

            controller.close();
        },
    });
};

const limitFor = (response: Response): BodyLimit => {
    if (!response.ok) {
        return { deadlineMs: ERROR_BODY_DEADLINE_MS, maxBytes: MAX_ERROR_BYTES, overflow: "end" };
    }

    return response.headers.get("content-type")?.includes("text/event-stream")
        ? { isEventStream: true, maxBytes: MAX_EVENT_BYTES, overflow: "fail" }
        : { maxBytes: MAX_ANSWER_BYTES, overflow: "fail" };
};

/**
 * `fetch` for an endpoint a person entered. A redirect could bounce the request onto a host its address check would have refused, so none is
 * followed. What the endpoint answers is read to a limit, since the AI SDK reads an answer whole: an error answer ends at
 * {@link MAX_ERROR_BYTES} and {@link ERROR_BODY_DEADLINE_MS}; an event stream fails past {@link MAX_EVENT_BYTES} in one event, and any other
 * answer past {@link MAX_ANSWER_BYTES}.
 */
export const endpointFetch: typeof fetch = async (input, init) => {
    const response = await fetch(input, { ...init, redirect: "manual" });

    if (!response.body) {
        return response;
    }

    return new Response(limitedBody(response.body, limitFor(response)), {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
    });
};

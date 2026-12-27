import { afterEach, describe, expect, it, vi } from "vitest";

import { endpointFetch, ERROR_BODY_DEADLINE_MS, MAX_ANSWER_BYTES, MAX_ERROR_BYTES, MAX_EVENT_BYTES } from "./endpoint-fetch";

/** An answer of `status` whose body goes on for `megabytes`. */
const serve = (status: number, megabytes: number, contentType = "application/json"): void => {
    let sent = 0;

    vi.stubGlobal(
        "fetch",
        vi.fn(
            async () =>
                new Response(
                    new ReadableStream<Uint8Array>({
                        pull: (controller) => {
                            sent += 1;

                            if (sent > megabytes) {
                                controller.close();
                            } else {
                                controller.enqueue(new Uint8Array(1024 * 1024).fill(97));
                            }
                        },
                    }),
                    { headers: { "content-type": contentType, "retry-after": "7" }, status },
                ),
        ),
    );
};

describe("endpointFetch", () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("ends an error answer without end, and keeps its status and headers", async () => {
        serve(429, Infinity);

        const response = await endpointFetch("https://models.example/v1");
        const text = await response.text();

        expect(text).toHaveLength(MAX_ERROR_BYTES);
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("7");
    });

    it("passes an answer that is no error on whole, and follows no redirect", async () => {
        serve(200, 2);

        const response = await endpointFetch("https://models.example/v1", { method: "POST" });
        const bytes = await response.arrayBuffer();

        expect(bytes.byteLength).toBe(2 * 1024 * 1024);
        expect(fetch).toHaveBeenCalledWith("https://models.example/v1", { method: "POST", redirect: "manual" });
    });

    it("fails an answer that is no error and no event stream, once it is past the limit", async () => {
        serve(200, Infinity);

        const response = await endpointFetch("https://models.example/v1", { method: "POST" });

        await expect(response.arrayBuffer()).rejects.toThrow("too large");
    });

    it("passes an answer right up to the limit", async () => {
        serve(200, MAX_ANSWER_BYTES / (1024 * 1024));

        const response = await endpointFetch("https://models.example/v1", { method: "POST" });

        await expect(response.arrayBuffer()).resolves.toHaveProperty("byteLength", MAX_ANSWER_BYTES);
    });

    it("fails an event that has no end", async () => {
        serve(200, Infinity, "text/event-stream; charset=utf-8");

        const response = await endpointFetch("https://models.example/v1", { method: "POST" });

        await expect(response.arrayBuffer()).rejects.toThrow("too large");
    });

    it.each([
        ["a line feed", "\n\n"],
        ["a carriage return and a line feed", "\r\n\r\n"],
        ["a carriage return alone", "\r\r"],
    ])("lets an event stream run on past the limit of one event, each ending with %s", async (_case, end) => {
        const event = new TextEncoder().encode(`data: ${"a".repeat(1024 * 1024)}${end}`);
        const count = MAX_EVENT_BYTES / (1024 * 1024) + 2;
        let sent = 0;

        vi.stubGlobal(
            "fetch",
            vi.fn(
                async () =>
                    new Response(
                        new ReadableStream<Uint8Array>({
                            pull: (controller) => {
                                sent += 1;

                                if (sent > count) {
                                    controller.close();
                                } else {
                                    controller.enqueue(event);
                                }
                            },
                        }),
                        { headers: { "content-type": "text/event-stream" } },
                    ),
            ),
        );

        const response = await endpointFetch("https://models.example/v1", { method: "POST" });

        await expect(response.arrayBuffer()).resolves.toHaveProperty("byteLength", event.byteLength * count);
    });

    it("hands an event stream on as it arrives, without holding it back", async () => {
        let controllerOf: ReadableStreamDefaultController<Uint8Array> | undefined;

        vi.stubGlobal(
            "fetch",
            vi.fn(
                async () =>
                    new Response(
                        new ReadableStream<Uint8Array>({
                            start: (controller) => {
                                controllerOf = controller;
                            },
                        }),
                        {
                            headers: { "content-type": "text/event-stream" },
                        },
                    ),
            ),
        );

        const response = await endpointFetch("https://models.example/v1", { method: "POST" });
        const reader = response.body?.getReader();

        controllerOf?.enqueue(new TextEncoder().encode("data: one\n\n"));

        await expect(reader?.read().then(({ value }) => new TextDecoder().decode(value))).resolves.toBe("data: one\n\n");
    });

    it("ends an error answer that stops answering at the deadline, and keeps what came", async () => {
        vi.useFakeTimers();
        vi.stubGlobal(
            "fetch",
            vi.fn(
                async () =>
                    new Response(
                        new ReadableStream<Uint8Array>({
                            pull: (controller) => {
                                controller.enqueue(new TextEncoder().encode("rate limited"));

                                return new Promise<void>(() => {});
                            },
                        }),
                        { status: 429 },
                    ),
            ),
        );

        const response = await endpointFetch("https://models.example/v1", { method: "POST" });
        const text = response.text();

        await vi.advanceTimersByTimeAsync(ERROR_BODY_DEADLINE_MS + 1);

        await expect(text).resolves.toBe("rate limited");
    });

    it("ends an error answer at the deadline although the upstream never settles its cancel", async () => {
        vi.useFakeTimers();
        vi.stubGlobal(
            "fetch",
            vi.fn(
                async () =>
                    new Response(
                        new ReadableStream<Uint8Array>({
                            cancel: () => new Promise<void>(() => {}),
                            pull: (controller) => {
                                controller.enqueue(new TextEncoder().encode("rate limited"));

                                return new Promise<void>(() => {});
                            },
                        }),
                        { status: 429 },
                    ),
            ),
        );

        const response = await endpointFetch("https://models.example/v1", { method: "POST" });
        const text = response.text();

        await vi.advanceTimersByTimeAsync(ERROR_BODY_DEADLINE_MS + 1);

        await expect(text).resolves.toBe("rate limited");
    });

    it("fails an answer past the limit although the upstream never settles its cancel", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(
                async () =>
                    new Response(
                        new ReadableStream<Uint8Array>({
                            cancel: () => new Promise<void>(() => {}),
                            pull: (controller) => {
                                controller.enqueue(new Uint8Array(1024 * 1024).fill(97));
                            },
                        }),
                    ),
            ),
        );

        const response = await endpointFetch("https://models.example/v1", { method: "POST" });

        await expect(response.arrayBuffer()).rejects.toThrow("too large");
    });
});

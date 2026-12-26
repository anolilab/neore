import { afterEach, describe, expect, it, vi } from "vitest";

import { endpointFetch, MAX_ERROR_BYTES } from "./endpoint-fetch";

/** An answer of `status` whose body goes on for `megabytes`. */
const serve = (status: number, megabytes: number): void => {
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
                    { headers: { "retry-after": "7" }, status },
                ),
        ),
    );
};

describe("endpointFetch", () => {
    afterEach(() => {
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
});

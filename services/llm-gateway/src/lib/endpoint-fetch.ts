/** The most of an error answer the AI SDK gets from a person's own endpoint: it reads one whole, up to 2 GiB. */
export const MAX_ERROR_BYTES = 256 * 1024;

/**
 * `fetch` for an endpoint a person entered. A redirect could bounce the request onto a host its address check would have refused, so none is
 * followed. An error answer ends at {@link MAX_ERROR_BYTES}.
 */
export const endpointFetch: typeof fetch = async (input, init) => {
    const response = await fetch(input, { ...init, redirect: "manual" });

    if (response.ok || !response.body) {
        return response;
    }

    let size = 0;
    const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform: (chunk, controller) => {
                controller.enqueue(chunk.subarray(0, MAX_ERROR_BYTES - size));
                size += chunk.byteLength;

                if (size >= MAX_ERROR_BYTES) {
                    controller.terminate();
                }
            },
        }),
    );

    return new Response(body, { headers: response.headers, status: response.status, statusText: response.statusText });
};

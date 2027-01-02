import { afterEach, describe, expect, it, vi } from "vitest";

import { UploadFailedError } from "./upload-error";
import { uploadFile } from "./upload-file";

const session = vi.hoisted(() => {
    return { token: vi.fn(async () => "session-jwt") };
});

vi.mock("@/lib/auth/server-functions", () => {
    return { default: session.token };
});

vi.mock("@/lib/env", () => {
    return { default: { VITE_LUNORA_URL: "http://localhost:8788" } };
});

const UPLOAD_URL = "http://localhost:8788/uploads/upload-1";

/** A TUS server as the backend's upload route answers, recording every request. */
const tusServer = (createStatus = 201, locationSuffix?: string) => {
    const requests: { headers: Headers; method: string; url: string }[] = [];
    let offset = 0;

    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);

        requests.push({ headers: request.headers, method: request.method, url: request.url });

        if (request.method === "POST") {
            // The backend's `Location` keeps the create's query.
            const location = `${UPLOAD_URL}${locationSuffix ?? new URL(request.url).search}`;

            return new Response(null, { headers: { Location: location, "Upload-Offset": "0" }, status: createStatus });
        }

        if (request.method === "PATCH") {
            const chunk = await request.arrayBuffer();

            offset += chunk.byteLength;

            return new Response(null, { headers: { "Upload-Offset": String(offset) }, status: 204 });
        }

        const status = request.method === "DELETE" ? 204 : 200;

        return new Response(null, { headers: { "Upload-Length": String(offset), "Upload-Offset": String(offset) }, status });
    });

    return { fetch, requests };
};

/** A token as the backend mints one, good for `secondsLeft` more of its fifteen minutes. */
const jwt = (name: string, secondsLeft: number): string => {
    const exp = Math.floor(Date.now() / 1000) + secondsLeft;

    return `header.${btoa(JSON.stringify({ exp, iat: exp - 900, sub: name }))}.signature`;
};

afterEach(() => {
    vi.unstubAllGlobals();
    session.token.mockReset().mockImplementation(async () => "session-jwt");
});

describe(uploadFile, () => {
    it("sends the file over TUS with the bearer in a header, never the URL, and answers the upload id", async () => {
        const server = tusServer();

        vi.stubGlobal("fetch", server.fetch);

        const progress: number[] = [];
        const id = await uploadFile(new File(["%PDF-1.7"], "a.pdf"), {
            contentType: "application/pdf",
            onProgress: (percent) => {
                progress.push(percent);
            },
        });

        expect(id).toBe("upload-1");
        expect(server.requests[0]).toMatchObject({ method: "POST", url: "http://localhost:8788/uploads" });
        // The declared type rides the metadata as `mimeType`, which the server prefers over `filetype`.
        expect(server.requests[0]?.headers.get("Upload-Metadata")).toContain(`mimeType ${btoa("application/pdf")}`);

        for (const request of server.requests) {
            expect(request.headers.get("Authorization")).toBe("Bearer session-jwt");
            expect(request.url).not.toContain("session-jwt");
        }

        expect(progress.at(-1)).toBe(100);
    });

    it.each(["knowledge", "reference-media"] as const)("answers the id alone for a %s upload, whose Location keeps the create's query", async (purpose) => {
        vi.stubGlobal("fetch", tusServer().fetch);

        await expect(uploadFile(new File(["ftyp"], "clip.mp4"), { contentType: "video/mp4", purpose })).resolves.toBe("upload-1");
    });

    it.each(["#part", "?purpose=knowledge#part"])("answers the id alone for a Location ending in %s", async (suffix) => {
        vi.stubGlobal("fetch", tusServer(201, suffix).fetch);

        await expect(uploadFile(new File(["%PDF-1.7"], "a.pdf"), { contentType: "application/pdf", purpose: "knowledge" })).resolves.toBe("upload-1");
    });

    it("reports 100 percent only once the upload is complete", async () => {
        vi.stubGlobal("fetch", tusServer().fetch);

        const progress: number[] = [];

        // One chunk and a byte: after the chunk the share rounds to 100.
        await uploadFile(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "a.pdf"), {
            contentType: "application/pdf",
            onProgress: (percent) => {
                progress.push(percent);
            },
        });

        expect(progress).toStrictEqual([99, 99, 100]);
    });

    it("declares a reference-media purpose on the create's URL, and only then", async () => {
        const server = tusServer();

        vi.stubGlobal("fetch", server.fetch);

        await uploadFile(new File(["ftyp"], "clip.mp4"), { contentType: "video/mp4", purpose: "reference-media" });
        await uploadFile(new File(["%PDF-1.7"], "a.pdf"), { contentType: "application/pdf" });

        expect(server.requests.filter((request) => request.method === "POST").map((request) => request.url)).toStrictEqual([
            "http://localhost:8788/uploads?purpose=reference-media",
            "http://localhost:8788/uploads",
        ]);
    });

    it("reads a new bearer during a knowledge upload once the held one runs out", async () => {
        const server = tusServer();
        const ending = jwt("ending", 30);
        const renewed = jwt("renewed", 900);

        vi.stubGlobal("fetch", server.fetch);
        session.token.mockResolvedValueOnce(ending).mockResolvedValue(renewed);

        await uploadFile(new File(["%PDF-1.7"], "a.pdf"), { contentType: "application/pdf", purpose: "knowledge" });

        const sent = server.requests.map((request) => request.headers.get("Authorization"));

        expect(server.requests[0]?.url).toBe("http://localhost:8788/uploads?purpose=knowledge");
        expect(sent).toStrictEqual([`Bearer ${ending}`, `Bearer ${renewed}`, `Bearer ${renewed}`]);
        // The renewed one is held, not read for every chunk.
        expect(session.token).toHaveBeenCalledTimes(2);
    });

    it.each([undefined, "reference-media" as const])("reads the bearer once for an upload with the purpose %s", async (purpose) => {
        vi.stubGlobal("fetch", tusServer().fetch);
        // Running out, which a knowledge upload would answer with a new read.
        session.token.mockResolvedValue(jwt("ending", 30));

        await uploadFile(new File(["ftyp"], "clip.mp4"), { contentType: "video/mp4", purpose });

        expect(session.token).toHaveBeenCalledTimes(1);
    });

    it("stops sending once aborted", async () => {
        const server = tusServer();
        const controller = new AbortController();

        // The first chunk stays unanswered until the request's signal ends it.
        vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
            if (init?.method !== "PATCH") {
                return await server.fetch(input, init);
            }

            return await new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
                controller.abort();
            });
        });

        await expect(
            uploadFile(new File(["%PDF-1.7"], "a.pdf"), { contentType: "application/pdf", purpose: "knowledge", signal: controller.signal }),
        ).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
    });

    it.each([
        [413, "too-large"],
        [415, "unsupported"],
        [403, "rejected"],
    ])("words a %i on create as %s", async (status, reason) => {
        vi.stubGlobal("fetch", tusServer(status).fetch);

        const error = await uploadFile(new File(["x"], "a.pdf"), { contentType: "application/pdf" }).catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(UploadFailedError);
        expect(error).toMatchObject({ reason, status });
    });

    describe("terminating an upload given up on", () => {
        type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

        const SENT_TOKEN = "session-jwt";
        /** The one `DELETE` of a knowledge upload, as the stub below records it: with the session's bearer. */
        const TERMINATION = { authorization: `Bearer ${SENT_TOKEN}`, url: `${UPLOAD_URL}?purpose=knowledge` };

        /** The TUS server, with `answer` taking the requests it returns a response for. */
        const stubServer = (answer: (init: RequestInit | undefined, server: Fetch) => Promise<Response> | undefined = () => undefined) => {
            const server = tusServer();
            const deletes: { authorization: null | string; url: string }[] = [];

            vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
                if (init?.method === "DELETE") {
                    deletes.push({ authorization: new Headers(init.headers).get("Authorization"), url: new Request(input).url });
                }

                return (await answer(init, async () => await server.fetch(input, init))) ?? (await server.fetch(input, init));
            });

            return deletes;
        };

        const send = async (purpose?: "knowledge" | "reference-media", signal?: AbortSignal) =>
            await uploadFile(new File(["%PDF-1.7"], "a.pdf"), { contentType: "application/pdf", purpose, signal });

        /**
         * A server whose first chunk is never answered: the upload is cancelled while it is on the way. `statuses` answers the `DELETE`s
         * in turn, the last one every one after it.
         */
        const cancelMidChunk = (controller: AbortController, ...statuses: number[]) =>
            stubServer((init) => {
                if (init?.method === "DELETE" && statuses.length > 0) {
                    const status = statuses.length > 1 ? statuses.shift() : statuses[0];

                    return Promise.resolve(new Response(null, { status }));
                }

                return init?.method === "PATCH"
                    ? new Promise<Response>((_resolve, reject) => {
                          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
                          controller.abort();
                      })
                    : undefined;
            });

        /** A server on which every chunk fails, past the client's retries. */
        const failedUpload = async (purpose: "knowledge" | "reference-media" | undefined, deleteFails = false) => {
            const deletes = stubServer((init) => {
                if (init?.method === "DELETE" && deleteFails) {
                    return Promise.reject(new TypeError("Failed to fetch"));
                }

                return init?.method === "PATCH" ? Promise.reject(new TypeError("Failed to fetch")) : undefined;
            });

            vi.useFakeTimers();

            try {
                const failed = expect(send(purpose)).rejects.toBeInstanceOf(UploadFailedError);

                await vi.advanceTimersByTimeAsync(30_000);
                await failed;
            } finally {
                vi.useRealTimers();
            }

            return deletes;
        };

        it("sends one DELETE with the bearer for a knowledge upload cancelled mid-chunk", async () => {
            const controller = new AbortController();
            const deletes = cancelMidChunk(controller);

            await expect(send("knowledge", controller.signal)).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
            await vi.waitFor(() => {
                expect(deletes).toStrictEqual([TERMINATION]);
            });
        });

        it("sends one DELETE for a knowledge upload cancelled just as its last byte arrived", async () => {
            const controller = new AbortController();
            const deletes = stubServer((init, server) =>
                init?.method === "HEAD"
                    ? server(UPLOAD_URL, init).then((response) => {
                          const { headers } = response;

                          // Read as the adapter settles: the abort lands once it has let go of the upload.
                          Object.defineProperty(response, "headers", {
                              get: () => {
                                  queueMicrotask(() => controller.abort());

                                  return headers;
                              },
                          });

                          return response;
                      })
                    : undefined,
            );

            await expect(send("knowledge", controller.signal)).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));
            await vi.waitFor(() => {
                expect(deletes).toStrictEqual([TERMINATION]);
            });
        });

        it("sends a DELETE for a knowledge upload that failed after its retries", async () => {
            const deletes = await failedUpload("knowledge");

            expect(deletes).toStrictEqual([TERMINATION]);
        });

        it("reports the upload's failure, whatever becomes of the DELETE", async () => {
            const deletes = await failedUpload("knowledge", true);

            expect(deletes).toHaveLength(1);
        });

        it.each([
            { sentBy: [1, 2, 3], statuses: [409, 409, 409] },
            { sentBy: [1, 2, 3], statuses: [409, 409, 204] },
            { sentBy: [1, 2, 3], statuses: [423, 423, 204] },
            { sentBy: [1, 2, 2], statuses: [409, 204] },
            { sentBy: [1, 1, 1], statuses: [204] },
            { sentBy: [1, 1, 1], statuses: [404] },
        ])("sends a refused DELETE again after 3 s and after the lease, no more: $statuses", async ({ sentBy, statuses }) => {
            const controller = new AbortController();
            const deletes = cancelMidChunk(controller, ...statuses);
            const sent: number[] = [];

            vi.useFakeTimers();

            try {
                await expect(send("knowledge", controller.signal)).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));

                // At once, after the short wait, and long after: the last must not come before the lease has run out.
                await vi.advanceTimersByTimeAsync(0);
                sent.push(deletes.length);
                await vi.advanceTimersByTimeAsync(60_000);
                sent.push(deletes.length);
                await vi.advanceTimersByTimeAsync(600_000);
                sent.push(deletes.length);
            } finally {
                vi.useRealTimers();
            }

            expect(sent).toStrictEqual(sentBy);
        });

        it("sends none when the create was refused, as there is no upload", async () => {
            const deletes = stubServer((init) => (init?.method === "POST" ? Promise.resolve(new Response(null, { status: 413 })) : undefined));

            await expect(send("knowledge")).rejects.toBeInstanceOf(UploadFailedError);
            expect(deletes).toStrictEqual([]);
        });

        it("sends none for a knowledge upload that succeeds, cancelled or not afterwards", async () => {
            const controller = new AbortController();
            const deletes = stubServer();

            await send("knowledge", controller.signal);
            controller.abort();

            expect(deletes).toStrictEqual([]);
        });

        it.each([undefined, "reference-media" as const])("sends none for an upload with the purpose %s, cancelled or failed", async (purpose) => {
            const controller = new AbortController();
            const cancelled = cancelMidChunk(controller);

            await expect(send(purpose, controller.signal)).rejects.toThrow(expect.objectContaining({ name: "AbortError" }));

            expect(cancelled).toStrictEqual([]);

            const failed = await failedUpload(purpose);

            expect(failed).toStrictEqual([]);
        });
    });

    describe("the close warning", () => {
        const isGuarded = (): boolean => {
            const event = new Event("beforeunload", { cancelable: true });

            globalThis.dispatchEvent(event);

            return event.defaultPrevented;
        };

        it("is on while the upload runs and off once it completes", async () => {
            const server = tusServer();
            const guardedDuring: boolean[] = [];

            vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
                guardedDuring.push(isGuarded());

                return server.fetch(input, init);
            });

            await uploadFile(new File(["%PDF-1.7"], "a.pdf"), { contentType: "application/pdf" });

            expect(guardedDuring.length).toBeGreaterThan(0);
            expect(guardedDuring.every(Boolean)).toBe(true);
            expect(isGuarded()).toBe(false);
        });

        it("is off after the upload fails", async () => {
            vi.stubGlobal("fetch", tusServer(413).fetch);

            await expect(uploadFile(new File(["x"], "a.pdf"), { contentType: "application/pdf" })).rejects.toBeInstanceOf(UploadFailedError);
            expect(isGuarded()).toBe(false);
        });

        it("is never on for an upload cancelled before it starts", async () => {
            const controller = new AbortController();

            controller.abort();

            await expect(uploadFile(new File(["x"], "a.pdf"), { contentType: "application/pdf", signal: controller.signal })).rejects.toThrow("aborted");
            expect(isGuarded()).toBe(false);
        });
    });
});

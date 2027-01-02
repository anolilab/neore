/**
 * `useLargeKnowledgeUploads` over the real TUS adapter: an upload outlives the component that started it; one given up on before its
 * finalize is terminated, which frees the quota it reserved; one being finalized never is.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cancelLargeKnowledgeUploads } from "@/features/knowledge/lib/large-upload-session";

import useLargeKnowledgeUploads from "./use-large-knowledge-uploads";

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: () => null,
        useLingui: () => {
            return { t: (text: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: text }, ...values) };
        },
    };
});

const toasted = vi.hoisted(() => {
    return { info: vi.fn() };
});

vi.mock("sonner", () => {
    return { toast: Object.assign(vi.fn(), { dismiss: vi.fn(), info: toasted.info }) };
});

vi.mock("@/lib/auth/server-functions", () => {
    return { default: async () => "session-jwt" };
});

vi.mock("@/lib/env", () => {
    return { default: { VITE_LUNORA_URL: "http://localhost:8788" } };
});

const UPLOAD_URL = "http://localhost:8788/uploads/upload-1";
const FILE = new File(["%PDF-1.7"], "a.pdf");

/** A TUS server, which holds the chunk until `answer` when `stall` is set. Answers the methods it was asked. */
const stubServer = (stall = false, deleteStatus = 204) => {
    const methods: string[] = [];
    const server = { answer: () => {}, methods };
    const offset = String(FILE.size);
    const done = (status: number) => new Response(null, { headers: { "Upload-Length": offset, "Upload-Offset": offset }, status });

    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? "GET";

        methods.push(method);

        if (method === "POST") {
            return new Response(null, { headers: { Location: `${UPLOAD_URL}?purpose=knowledge`, "Upload-Offset": "0" }, status: 201 });
        }

        if (method === "PATCH" && stall) {
            return await new Promise<Response>((resolve, reject) => {
                server.answer = () => resolve(done(200));
                init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
            });
        }

        return done(method === "DELETE" ? deleteStatus : 200);
    });

    return server;
};

/** An upload under way, its chunk on the way to a server that has not answered. */
const sending = async (deleteStatus?: number) => {
    const server = stubServer(true, deleteStatus);
    const finalize = vi.fn(async () => {});
    const view = renderHook(() => useLargeKnowledgeUploads());
    let sent!: Promise<boolean>;

    await act(async () => {
        sent = view.result.current.send(FILE, finalize);
    });
    await vi.waitFor(() => {
        expect(server.methods).toContain("PATCH");
    });

    return { finalize, sent, server, view };
};

const deletes = (methods: string[]) => methods.filter((method) => method === "DELETE");

afterEach(() => {
    act(() => cancelLargeKnowledgeUploads());
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

describe(useLargeKnowledgeUploads, () => {
    it("keeps sending once the component is gone, shows it to the next one, and finalizes once", async () => {
        const { finalize, sent, server, view } = await sending();

        view.unmount();

        const { result: reopened } = renderHook(() => useLargeKnowledgeUploads());

        expect(reopened.current.uploads.map(({ name }) => name)).toStrictEqual(["a.pdf"]);
        expect(finalize).not.toHaveBeenCalled();

        await act(async () => server.answer());

        await expect(sent).resolves.toBe(true);
        expect(finalize).toHaveBeenCalledExactlyOnceWith("upload-1");
        expect(reopened.current.uploads).toStrictEqual([]);
        expect(deletes(server.methods)).toHaveLength(0);
    });

    it("terminates a cancelled upload, and finalizes nothing", async () => {
        const { finalize, sent, server, view } = await sending();

        await act(async () => view.result.current.uploads[0]?.cancel());

        await expect(sent).resolves.toBe(false);
        await vi.waitFor(() => {
            expect(deletes(server.methods)).toHaveLength(1);
        });
        expect(finalize).not.toHaveBeenCalled();
        expect(toasted.info).toHaveBeenCalledExactlyOnceWith("Cancelled the upload of a.pdf");
    });

    it("terminates every upload when the session ends, without naming the file", async () => {
        const { finalize, sent, server, view } = await sending();

        await act(async () => cancelLargeKnowledgeUploads());

        await expect(sent).resolves.toBe(false);
        await vi.waitFor(() => {
            expect(deletes(server.methods)).toHaveLength(1);
        });
        expect(view.result.current.uploads).toStrictEqual([]);
        expect(finalize).not.toHaveBeenCalled();
        expect(toasted.info).not.toHaveBeenCalled();
    });

    it("goes on asking a server that refuses the termination", async () => {
        const { sent, server, view } = await sending(409);

        vi.useFakeTimers();

        try {
            await act(async () => {
                view.result.current.uploads[0]?.cancel();
            });
            await expect(sent).resolves.toBe(false);
            await vi.advanceTimersByTimeAsync(600_000);
        } finally {
            vi.useRealTimers();
        }

        expect(deletes(server.methods)).toHaveLength(3);
    });

    it("terminates nothing once the finalize has started, and says nothing of it to a session that came after", async () => {
        const { methods } = stubServer();
        let finish!: () => void;
        const finalize = vi.fn(
            async () =>
                await new Promise<void>((resolve) => {
                    finish = resolve;
                }),
        );
        const view = renderHook(() => useLargeKnowledgeUploads());
        let sent!: Promise<boolean>;

        await act(async () => {
            sent = view.result.current.send(FILE, finalize);
        });
        await vi.waitFor(() => {
            expect(finalize).toHaveBeenCalledWith("upload-1");
        });

        cancelLargeKnowledgeUploads();
        finish();

        await expect(sent).resolves.toBe(false);
        expect(methods).not.toContain("DELETE");
    });
});

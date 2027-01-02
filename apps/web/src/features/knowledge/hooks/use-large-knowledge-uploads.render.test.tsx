/**
 * `useLargeKnowledgeUploads` over the real TUS adapter: an upload given up on before its finalize is terminated, which frees
 * the quota it reserved; one being finalized never is.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import useLargeKnowledgeUploads from "./use-large-knowledge-uploads";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (text: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: text }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { info: vi.fn() } };
});

vi.mock("@/lib/auth/server-functions", () => {
    return { default: async () => "session-jwt" };
});

vi.mock("@/lib/env", () => {
    return { default: { VITE_LUNORA_URL: "http://localhost:8788" } };
});

const UPLOAD_URL = "http://localhost:8788/uploads/upload-1";
const FILE = new File(["%PDF-1.7"], "a.pdf");

/** A TUS server, which leaves the chunk unanswered when `stall` is set. Answers the methods it was asked. */
const stubServer = (stall = false, deleteStatus = 204) => {
    const methods: string[] = [];

    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? "GET";

        methods.push(method);

        if (method === "POST") {
            return new Response(null, { headers: { Location: `${UPLOAD_URL}?purpose=knowledge`, "Upload-Offset": "0" }, status: 201 });
        }

        if (method === "PATCH" && stall) {
            return await new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
            });
        }

        const offset = String(FILE.size);

        return new Response(null, { headers: { "Upload-Length": offset, "Upload-Offset": offset }, status: method === "DELETE" ? deleteStatus : 200 });
    });

    return methods;
};

/** An upload under way, its chunk on the way to a server that never answers. */
const sending = async (deleteStatus?: number) => {
    const methods = stubServer(true, deleteStatus);
    const finalize = vi.fn(async () => {});
    const view = renderHook(() => useLargeKnowledgeUploads());
    let sent!: Promise<boolean>;

    await act(async () => {
        sent = view.result.current.send(FILE, finalize);
    });
    await vi.waitFor(() => {
        expect(methods).toContain("PATCH");
    });

    return { finalize, methods, sent, view };
};

afterEach(() => {
    vi.unstubAllGlobals();
});

describe(useLargeKnowledgeUploads, () => {
    it.each([
        ["cancelled", (view: Awaited<ReturnType<typeof sending>>["view"]) => view.result.current.uploads[0]?.cancel()],
        ["left by closing the panel", (view: Awaited<ReturnType<typeof sending>>["view"]) => view.unmount()],
    ])("terminates an upload %s, and finalizes nothing", async (_, giveUp) => {
        const { finalize, view, methods, sent } = await sending();

        await act(async () => {
            giveUp(view);
        });

        await expect(sent).resolves.toBe(false);
        await vi.waitFor(() => {
            expect(methods.filter((method) => method === "DELETE")).toHaveLength(1);
        });
        expect(finalize).not.toHaveBeenCalled();
    });

    it("goes on asking a server that refuses after the panel has closed", async () => {
        const { methods, sent, view } = await sending(409);

        vi.useFakeTimers();

        try {
            await act(async () => {
                view.unmount();
            });
            await expect(sent).resolves.toBe(false);
            await vi.advanceTimersByTimeAsync(600_000);
        } finally {
            vi.useRealTimers();
        }

        expect(methods.filter((method) => method === "DELETE")).toHaveLength(3);
    });

    it("terminates nothing once the finalize has started, even when the panel is closed", async () => {
        const methods = stubServer();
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

        view.unmount();
        finish();

        await expect(sent).resolves.toBe(true);
        expect(methods).not.toContain("DELETE");
    });
});

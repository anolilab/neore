/** `useStopExtraction`: the Stop of a document read calls `cancelChatFileExtraction` once, reads the status again, and a failed call shows the usual error toast. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        cancel: vi.fn(),
        showError: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: harness.showError };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                file: {
                    cancelChatFileExtraction: {
                        mutationOptions: () => {
                            return { mutationFn: async (input: unknown) => await harness.cancel(input) };
                        },
                    },
                    getChatFileExtraction: { queryKey: (input: unknown) => ["getChatFileExtraction", input] },
                },
            };
        },
    };
});

const { useStopExtraction } = await import("./use-attachment-extraction");

const mount = (queryClient: QueryClient, fileId: string | undefined) =>
    renderHook(() => useStopExtraction(fileId), {
        wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
    });

afterEach(() => {
    vi.clearAllMocks();
});

describe("useStopExtraction", () => {
    it("stops the job of the file and is pending while the call runs", async () => {
        // A call that has not answered yet.
        harness.cancel.mockReturnValue(new Promise<boolean>(() => {}));

        const { result } = mount(new QueryClient(), "file_1");

        expect(result.current.isPending).toBe(false);
        act(() => result.current.stop());
        await waitFor(() => expect(result.current.isPending).toBe(true));
        expect(harness.cancel).toHaveBeenCalledOnce();
        expect(harness.cancel.mock.calls[0]?.[0]).toEqual({ fileId: "file_1" });
    });

    it("reads the status again once the call is answered, so the stopped wording shows at once", async () => {
        const queryClient = new QueryClient();
        const invalidate = vi.spyOn(queryClient, "invalidateQueries");

        harness.cancel.mockResolvedValue(true);

        const { result } = mount(queryClient, "file_1");

        act(() => result.current.stop());
        await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["getChatFileExtraction", { fileId: "file_1" }] }));
        await waitFor(() => expect(result.current.isPending).toBe(false));
        expect(harness.showError).not.toHaveBeenCalled();
    });

    it("shows the usual error toast when the call fails", async () => {
        harness.cancel.mockRejectedValue(new Error("rate limited"));

        const { result } = mount(new QueryClient(), "file_1");

        act(() => result.current.stop());
        await waitFor(() => expect(harness.showError).toHaveBeenCalledWith("Could not stop reading this document. Try again in a moment."));
        await waitFor(() => expect(result.current.isPending).toBe(false));
    });

    it("sends nothing without a file", () => {
        const { result } = mount(new QueryClient(), undefined);

        act(() => result.current.stop());
        expect(harness.cancel).not.toHaveBeenCalled();
    });
});

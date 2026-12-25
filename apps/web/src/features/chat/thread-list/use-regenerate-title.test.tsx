// @vitest-environment jsdom

/** Who is asked for a new title, and what the person is told. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
    return { cloud: vi.fn(async () => {}), local: vi.fn(async () => "saved"), model: "", showError: vi.fn(), showSuccess: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { _: (value: string) => value }, t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray) => strings.join("") };
});
vi.mock("@neore/backend/api", () => {
    return { api: { chat: { functions: { regenerateThreadTitle: {} } } } };
});
vi.mock("@/lib/toast", () => {
    return { showError: state.showError, showSuccess: state.showSuccess };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                auth: {
                    functions: {
                        getUserSettings: {
                            queryOptions: () => {
                                return {
                                    queryFn: () => {
                                        return { backgroundModel: state.model };
                                    },
                                    queryKey: ["settings"],
                                };
                            },
                        },
                    },
                },
            };
        },
        useLunoraActionOptions: () => {
            return { mutationFn: state.cloud };
        },
    };
});
vi.mock("@/features/local-models/hooks/use-local-title", () => {
    return { default: () => state.local };
});

const { SmallJobError } = await import("@/features/local-models/hooks/use-small-job");
const { default: useRegenerateTitle } = await import("./use-regenerate-title");

const regenerate = async (isLocal: boolean) => {
    const client = new QueryClient();
    const { result } = renderHook(() => useRegenerateTitle("t1", { enabled: true }), {
        wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    });

    await waitFor(() => expect(client.getQueryData(["settings"])).toBeDefined());
    await waitFor(() => expect(result.current.isLocal).toBe(isLocal));
    act(() => result.current.regenerate());
    await waitFor(() => expect(state.showError.mock.calls.length + state.showSuccess.mock.calls.length).toBe(1));
};

beforeEach(() => {
    vi.clearAllMocks();
    state.model = "custom:home/small";
});

describe(useRegenerateTitle, () => {
    it("asks the cloud when no local model is chosen", async () => {
        state.model = "";
        await regenerate(false);

        expect(state.cloud).toHaveBeenCalledTimes(1);
        expect(state.local).not.toHaveBeenCalled();
    });

    it("asks the chosen local model, and never the cloud", async () => {
        await regenerate(true);

        expect(state.local).toHaveBeenCalledWith("t1", { regenerate: true });
        expect(state.cloud).not.toHaveBeenCalled();
        expect(state.showSuccess).toHaveBeenCalledTimes(1);
    });

    it("says why the local model wrote none, in words, and asks no cloud model instead", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        state.local.mockRejectedValueOnce(new SmallJobError({ kind: "app-needed" }));
        await regenerate(true);

        expect(state.showError.mock.calls[0]?.[0]).toContain("through the Neore app");
        expect(state.cloud).not.toHaveBeenCalled();
    });
});

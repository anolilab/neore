// @vitest-environment jsdom

/**
 * Clear all is offered whenever anything is stored, with memory on or off, or when what is stored could not be read,
 * and a clear that stopped early offers to try again.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        clear: vi.fn((_args: unknown): Promise<{ deleted: number; done: boolean; left: number | null }> =>
            Promise.resolve({ deleted: 0, done: true, left: 0 }),
        ),
        stats: { byType: {}, capped: false, hasDigests: false, pinned: 0, retired: 0, total: 0 },
        /** While set, the stats read fails. */
        statsFail: false,
        statsReads: 0,
    };
});

const toast = vi.hoisted(() => {
    return { error: vi.fn(), success: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return { toast };
});

vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});

vi.mock("@neore/backend/api", () => {
    return { api: { memory: { functions: { clearAllUserMemories: "clearAllUserMemories" } } } };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUpdateUserSettings: () => {
            return { mutateAsync: vi.fn() };
        },
        useUserSettings: () => {
            return { data: { memoryEnabled: false } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const mutation = () => {
        return {
            mutationOptions: () => {
                return { mutationFn: vi.fn() };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                memory: {
                    functions: {
                        deleteMemory: mutation(),
                        getMemoryStats: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        harness.statsReads += 1;

                                        if (harness.statsFail) {
                                            throw new Error("stats unavailable");
                                        }

                                        return harness.stats;
                                    },
                                    queryKey: ["stats"],
                                };
                            },
                        },
                        listUserMemories: {
                            queryOptions: () => {
                                return { queryFn: async () => [], queryKey: ["memories"] };
                            },
                        },
                        setMemoryPinned: mutation(),
                        updateMemory: mutation(),
                    },
                },
            };
        },
        useLunoraActionOptions: () => {
            return { mutationFn: harness.clear };
        },
    };
});

// The sections around Clear all read their own data; they are not what this checks.
for (const child of [
    "./memory-digest-card",
    "./memory-export-button",
    "./memory-file-import",
    "./memory-import-dialog",
    "./retired-memories",
    "./schedule-ideas-switch",
]) {
    vi.doMock(child, () => {
        return { default: () => null };
    });
}

const { default: MemorySettings } = await import("./memory-settings");

/** The confirmation's wording when the stats could not be read: no count. */
const NO_COUNT_CONFIRMATION = /^This will permanently delete all memories and their daily digests/;

const renderSettings = (): void => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });

    render(
        <QueryClientProvider client={client}>
            <MemorySettings />
        </QueryClientProvider>,
    );
};

const clearAll = async (): Promise<void> => {
    fireEvent.click(await screen.findByRole("button", { name: "Clear All Memories" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete All" }));
};

beforeEach(() => {
    vi.clearAllMocks();
    harness.stats = { byType: {}, capped: false, hasDigests: false, pinned: 0, retired: 0, total: 0 };
    harness.statsFail = false;
    harness.statsReads = 0;
    harness.clear.mockResolvedValue({ deleted: 0, done: true, left: 0 });
});

describe("MemorySettings with memory off", () => {
    it("offers Clear all for retired memories still stored, and clears them", async () => {
        harness.stats = { ...harness.stats, retired: 3 };
        harness.clear.mockResolvedValue({ deleted: 3, done: true, left: 0 });
        renderSettings();

        await clearAll();

        await waitFor(() => {
            expect(toast.success).toHaveBeenCalledWith("Cleared 3 memories");
        });
        expect(harness.clear).toHaveBeenCalledTimes(1);
    });

    it("offers Clear all for digests left with no memory, and offers to try again when it stops early", async () => {
        harness.stats = { ...harness.stats, hasDigests: true };
        harness.clear.mockResolvedValueOnce({ deleted: 0, done: false, left: 100 });
        renderSettings();

        await clearAll();

        await waitFor(() => {
            expect(toast.error).toHaveBeenCalledWith("Failed to clear memories", { action: { label: "Try again", onClick: expect.any(Function) } });
        });

        const [, options] = toast.error.mock.calls[0] as [string, { action: { onClick: () => void } }];

        options.action.onClick();

        await waitFor(() => {
            expect(harness.clear).toHaveBeenCalledTimes(2);
        });
    });

    it("shows a failed stats read as an error with Try again, and keeps Clear all available", async () => {
        harness.statsFail = true;
        renderSettings();

        expect(await screen.findByText("Memory counts could not be loaded.")).toBeTruthy();

        // Clear all is still offered, and its confirmation names no count it could not read.
        fireEvent.click(screen.getByRole("button", { name: "Clear All Memories" }));

        expect(await screen.findByText(NO_COUNT_CONFIRMATION)).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Delete All" }));

        await waitFor(() => {
            expect(harness.clear).toHaveBeenCalledTimes(1);
        });

        // Try again reads the stats again; once they load, the error goes.
        harness.statsFail = false;
        harness.stats = { ...harness.stats, retired: 2 };

        const reads = harness.statsReads;

        // Found once the confirmation has closed.
        fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

        await waitFor(() => {
            expect(screen.queryByText("Memory counts could not be loaded.")).toBeNull();
        });
        expect(harness.statsReads).toBeGreaterThan(reads);
    });

    it("offers no Clear all when nothing is stored", async () => {
        renderSettings();

        await screen.findByText("Enable memory");

        expect(screen.queryByRole("button", { name: "Clear All Memories" })).toBeNull();
    });
});

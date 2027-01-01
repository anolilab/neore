// @vitest-environment jsdom

/**
 * Clear all is offered whenever anything is stored, with memory on or off, or when what is stored could not be read,
 * and a clear that stopped early offers to try again. Erasing retired memories is offered while any is stored.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

type EraseResult = { cursor?: string | null; deleted: number; done: boolean; left: number | null };

const harness = vi.hoisted(() => {
    return {
        clear: vi.fn((_args: unknown): Promise<{ deleted: number; done: boolean; left: number | null }> =>
            Promise.resolve({ deleted: 0, done: true, left: 0 }),
        ),
        erase: vi.fn((_args: unknown): Promise<EraseResult> => Promise.resolve({ deleted: 0, done: true, left: 0 })),
        /** While set, the list read fails; while a promise, it waits for it. */
        listFail: false,
        listHold: null as Promise<void> | null,
        stats: { byType: {}, capped: false, hasDigests: false, pinned: 0, retired: 0, retiredCapped: false, total: 0 },
        /** While set, the stats read fails. */
        statsFail: false,
        statsReads: 0,
    };
});

const toast = vi.hoisted(() => {
    return { dismiss: vi.fn(), error: vi.fn((_message: string, _options?: unknown) => "toast-id"), success: vi.fn() };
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

const native = vi.hoisted(() => {
    return { notifyNative: vi.fn(async (_notification: { title: string }) => {}) };
});

vi.mock("@/lib/native/bridge", () => native);

vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});

vi.mock("@neore/backend/api", () => {
    return { api: { memory: { functions: { clearAllUserMemories: "clearAllUserMemories", eraseRetiredMemories: "eraseRetiredMemories" } } } };
});

// What the active organization's policy makes of a setting; none unless a test sets one.
const policy = vi.hoisted(() => {
    return { locked: new Set<string>(), overrides: {} as Record<string, boolean>, unavailable: false };
});

vi.mock("@/features/auth/hooks/use-effective-setting", () => {
    return {
        useEffectiveSetting: () => {
            return {
                locked: (key: string) => policy.locked.has(key),
                readOnly: (key: string) => policy.locked.has(key) || policy.unavailable,
                note: (key: string) => (policy.locked.has(key) ? "Managed by your organization." : undefined),
                unavailable: policy.unavailable,
                value: (key: string, stored: boolean | undefined) => policy.overrides[key] ?? stored,
            };
        },
    };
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
                                return {
                                    queryFn: async () => {
                                        await harness.listHold;

                                        if (harness.listFail) {
                                            throw new Error("list unavailable");
                                        }

                                        return [];
                                    },
                                    queryKey: ["memories"],
                                };
                            },
                        },
                        setMemoryPinned: mutation(),
                        updateMemory: mutation(),
                    },
                },
            };
        },
        useLunoraActionOptions: (reference: string) => {
            return { mutationFn: reference === "eraseRetiredMemories" ? harness.erase : harness.clear };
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
const TWO_MEMORIES_CONFIRMATION = /^This will permanently delete all 2 memories/;
const LEARNING_RESUMES = /start learning fresh/;
const NO_MEMORIES_YET = /No memories yet/;
const FOUR_RETIRED_CONFIRMATION = /^This will permanently delete 4 retired memories/;
const ALL_RETIRED_CONFIRMATION = /^This will permanently delete all retired memories/;

/** An answer the test hands back when it chooses, so a request stays in flight meanwhile. */
const held = <Result,>(): { finish: (result: Result) => void; promise: Promise<Result> } => {
    const control = {} as { finish: (result: Result) => void };
    // The tsconfig lib predates `Promise.withResolvers`.
    const promise = new Promise<Result>((resolve) => {
        control.finish = resolve;
    });

    return { finish: control.finish, promise };
};

/** Presses the "Try again" of the toast.error call at `index`. */
const pressTryAgain = (index: number): void => {
    (toast.error.mock.calls[index] as [string, { action: { onClick: () => void } }])[1].action.onClick();
};

const renderSettings = (): { client: QueryClient } => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });

    render(
        <QueryClientProvider client={client}>
            <MemorySettings />
        </QueryClientProvider>,
    );

    return { client };
};

const clearAll = async (): Promise<void> => {
    fireEvent.click(await screen.findByRole("button", { name: "Clear all memories" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete all" }));
};

const eraseRetired = async (): Promise<void> => {
    fireEvent.click(await screen.findByRole("button", { name: "Erase retired memories" }));
    fireEvent.click(await screen.findByRole("button", { name: "Erase" }));
};

beforeEach(() => {
    vi.clearAllMocks();
    policy.overrides = {};
    policy.locked = new Set();
    policy.unavailable = false;
    harness.stats = { byType: {}, capped: false, hasDigests: false, pinned: 0, retired: 0, retiredCapped: false, total: 0 };
    harness.listFail = false;
    harness.listHold = null;
    harness.statsFail = false;
    harness.statsReads = 0;
    harness.clear.mockResolvedValue({ deleted: 0, done: true, left: 0 });
    harness.erase.mockResolvedValue({ deleted: 0, done: true, left: 0 });
});

describe("MemorySettings under an organization policy", () => {
    it("lists what a run stored for someone whose switch an organization turned on, though they stored off", async () => {
        policy.overrides = { memoryEnabled: true };
        harness.stats = { ...harness.stats, total: 4 };
        renderSettings();

        expect(await screen.findByText("4 memories")).toBeTruthy();
    });

    it("says the list is loading, not empty, while stored memories are still being read with both switches off", async () => {
        const listing = held<void>();

        harness.listHold = listing.promise;
        harness.stats = { ...harness.stats, total: 4 };
        renderSettings();

        expect(await screen.findByText("Loading memories…")).toBeTruthy();
        expect(screen.queryByText(NO_MEMORIES_YET)).toBeNull();

        listing.finish();
        expect(await screen.findByText(NO_MEMORIES_YET)).toBeTruthy();
    });

    it("says the list could not be loaded, not that it is empty, and reads it again on Retry", async () => {
        const user = userEvent.setup();

        harness.listFail = true;
        harness.stats = { ...harness.stats, total: 4 };
        renderSettings();

        expect(await screen.findByText("Your memories could not be loaded.")).toBeTruthy();
        expect(screen.queryByText(NO_MEMORIES_YET)).toBeNull();

        harness.listFail = false;
        await user.click(screen.getByRole("button", { name: "Retry" }));

        expect(await screen.findByText(NO_MEMORIES_YET)).toBeTruthy();
    });

    it("makes the memory switch read-only while the policy locks it", async () => {
        policy.locked = new Set(["memoryEnabled"]);
        renderSettings();

        const memory = await screen.findByRole("switch", { name: "Enable memory" });

        expect(memory.matches(":disabled, [data-disabled]")).toBe(true);
        expect(screen.getByText("Managed by your organization.")).toBeTruthy();
    });

    it("shows the switch as a run reads it, and leaves the imports to the stored value the backend gates on", async () => {
        policy.overrides = { memoryEnabled: true };
        renderSettings();

        const memory = await screen.findByRole("switch", { name: "Enable memory" });

        expect(memory.getAttribute("aria-checked")).toBe("true");
    });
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
        const user = userEvent.setup();

        harness.statsFail = true;
        renderSettings();

        expect(await screen.findByText("Memory counts could not be loaded.")).toBeTruthy();

        // Clear all is still offered, and its confirmation names no count it could not read.
        await user.click(screen.getByRole("button", { name: "Clear all memories" }));

        expect(await screen.findByText(NO_COUNT_CONFIRMATION)).toBeTruthy();
        // Memory is off: clearing turns nothing on, so nothing is said about learning again.
        expect(screen.queryByText(LEARNING_RESUMES)).toBeNull();

        await user.click(screen.getByRole("button", { name: "Delete all" }));

        await waitFor(() => {
            expect(harness.clear).toHaveBeenCalledTimes(1);
        });
        // The clear reads the stats again too, and that read fails as well: two reads so far.
        await waitFor(() => {
            expect(harness.statsReads).toBe(2);
        });

        // Try again reads the stats once more; once they load, the error goes and the counts read now are shown.
        harness.statsFail = false;
        harness.stats = { ...harness.stats, retired: 2 };

        // Found once the confirmation has closed.
        await user.click(await screen.findByRole("button", { name: "Try again" }));

        await waitFor(() => {
            expect(screen.queryByText("Memory counts could not be loaded.")).toBeNull();
        });
        expect(harness.statsReads).toBe(3);

        await user.click(screen.getByRole("button", { name: "Clear all memories" }));

        expect(await screen.findByText(TWO_MEMORIES_CONFIRMATION)).toBeTruthy();
    });

    it("keeps the confirmation closed when the list empties while it is open and something is stored again", async () => {
        const user = userEvent.setup();

        harness.stats = { ...harness.stats, retired: 1 };

        const { client } = renderSettings();

        await user.click(await screen.findByRole("button", { name: "Clear all memories" }));
        await screen.findByRole("button", { name: "Delete all" });

        // Cleared elsewhere: the next read finds nothing, and Clear all goes with its open confirmation.
        harness.stats = { ...harness.stats, retired: 0 };
        await act(async () => {
            await client.refetchQueries({ queryKey: ["stats"] });
        });

        // The open confirmation closes, and Clear all goes.
        await waitFor(() => {
            expect(screen.queryByRole("button", { hidden: true, name: "Delete all" })).toBeNull();
        });
        expect(screen.queryByRole("button", { name: "Clear all memories" })).toBeNull();

        // A memory is stored again: Clear all is back, and its confirmation stays closed.
        harness.stats = { ...harness.stats, retired: 1 };
        await act(async () => {
            await client.refetchQueries({ queryKey: ["stats"] });
        });

        expect(await screen.findByRole("button", { name: "Clear all memories" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Delete all" })).toBeNull();
    });

    it("reads the counts again when the page opens, so a count cached before memories were added elsewhere is not shown", async () => {
        const user = userEvent.setup();

        // A client that keeps every answer fresh, as a cached zero from an earlier visit would be.
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false, staleTime: Infinity } } });

        client.setQueryData(["stats"], { ...harness.stats });
        // Memories were added since, in another tab or by the AI.
        harness.stats = { ...harness.stats, retired: 2 };

        render(
            <QueryClientProvider client={client}>
                <MemorySettings />
            </QueryClientProvider>,
        );

        await user.click(await screen.findByRole("button", { name: "Clear all memories" }));

        expect(await screen.findByText(TWO_MEMORIES_CONFIRMATION)).toBeTruthy();
    });

    it("offers no Clear all when nothing is stored", async () => {
        renderSettings();

        await screen.findByText("Enable memory");

        expect(screen.queryByRole("button", { name: "Clear all memories" })).toBeNull();
    });
});

describe("erasing retired memories", () => {
    it("is offered while retired memories are stored, names their count, and erases only them", async () => {
        const user = userEvent.setup();

        harness.stats = { ...harness.stats, retired: 4, total: 2 };
        harness.erase.mockResolvedValue({ deleted: 4, done: true, left: 0 });
        renderSettings();

        await user.click(await screen.findByRole("button", { name: "Erase retired memories" }));

        expect(await screen.findByText(FOUR_RETIRED_CONFIRMATION)).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Erase" }));

        await waitFor(() => {
            expect(toast.success).toHaveBeenCalledWith("Erased 4 retired memories");
        });
        expect(harness.erase).toHaveBeenCalledTimes(1);
        expect(harness.clear).not.toHaveBeenCalled();
    });

    it("offers to try again from where the erase stopped", async () => {
        const user = userEvent.setup();

        harness.stats = { ...harness.stats, retired: 1 };
        harness.erase.mockResolvedValueOnce({ cursor: "stopped-here", deleted: 0, done: false, left: 1 });
        renderSettings();

        await user.click(await screen.findByRole("button", { name: "Erase retired memories" }));
        await user.click(await screen.findByRole("button", { name: "Erase" }));

        await waitFor(() => {
            expect(toast.error).toHaveBeenCalledWith("Failed to erase retired memories", { action: { label: "Try again", onClick: expect.any(Function) } });
        });

        const [, options] = toast.error.mock.calls[0] as [string, { action: { onClick: () => void } }];

        options.action.onClick();

        await waitFor(() => {
            expect(harness.erase).toHaveBeenCalledTimes(2);
        });
        expect(harness.erase.mock.calls[1]?.[0]).toStrictEqual({ cursor: "stopped-here" });
    });

    it("is offered once a retired memory is stored, and not before", async () => {
        harness.stats = { ...harness.stats, hasDigests: true, total: 3 };

        const { client } = renderSettings();

        await screen.findByRole("button", { name: "Clear all memories" });

        expect(screen.queryByRole("button", { name: "Erase retired memories" })).toBeNull();

        harness.stats = { ...harness.stats, retired: 1 };
        await act(async () => {
            await client.refetchQueries({ queryKey: ["stats"] });
        });

        expect(await screen.findByRole("button", { name: "Erase retired memories" })).toBeTruthy();
    });

    it("is not offered to a large account with no retired row", async () => {
        harness.stats = { ...harness.stats, capped: true, total: 2000 };
        renderSettings();

        await screen.findByRole("button", { name: "Clear all memories" });

        expect(screen.queryByRole("button", { name: "Erase retired memories" })).toBeNull();
    });

    it("stays offered when the counts could not be read, and names no count", async () => {
        const user = userEvent.setup();

        harness.statsFail = true;
        renderSettings();

        expect(await screen.findByText("Memory counts could not be loaded.")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Erase retired memories" }));

        expect(await screen.findByText(ALL_RETIRED_CONFIRMATION)).toBeTruthy();
    });

    it("keeps where a stopped erase goes on: a failed retry offers it again, and so does the button", async () => {
        const user = userEvent.setup();

        harness.stats = { ...harness.stats, retired: 1 };
        harness.erase.mockResolvedValueOnce({ cursor: "stopped-here", deleted: 0, done: false, left: 1 });
        harness.erase.mockRejectedValueOnce(new Error("offline"));
        harness.erase.mockResolvedValueOnce({ cursor: "further-on", deleted: 1, done: false, left: 1 });
        renderSettings();

        await user.click(await screen.findByRole("button", { name: "Erase retired memories" }));
        await user.click(await screen.findByRole("button", { name: "Erase" }));

        await waitFor(() => {
            expect(toast.error).toHaveBeenCalledTimes(1);
        });

        (toast.error.mock.calls[0] as [string, { action: { onClick: () => void } }])[1].action.onClick();

        await waitFor(() => {
            expect(toast.error).toHaveBeenCalledTimes(2);
        });

        // The retry failed: its toast retries from the same place.
        (toast.error.mock.calls[1] as [string, { action: { onClick: () => void } }])[1].action.onClick();

        await waitFor(() => {
            expect(harness.erase).toHaveBeenCalledTimes(3);
        });

        // The button goes on from where the last erase stopped.
        await user.click(await screen.findByRole("button", { name: "Erase retired memories" }));
        await user.click(await screen.findByRole("button", { name: "Erase" }));

        await waitFor(() => {
            expect(harness.erase).toHaveBeenCalledTimes(4);
        });
        expect(harness.erase.mock.calls.map(([variables]) => variables)).toStrictEqual([
            { cursor: undefined },
            { cursor: "stopped-here" },
            { cursor: "stopped-here" },
            { cursor: "further-on" },
        ]);
    });

    it("runs one erase at a time: a Try again pressed while one runs does nothing", async () => {
        const user = userEvent.setup();

        harness.stats = { ...harness.stats, retired: 1 };
        harness.erase.mockResolvedValueOnce({ cursor: "first-stop", deleted: 0, done: false, left: 1 });

        const running = held<EraseResult>();

        harness.erase.mockImplementationOnce(async () => await running.promise);
        renderSettings();

        await user.click(await screen.findByRole("button", { name: "Erase retired memories" }));
        await user.click(await screen.findByRole("button", { name: "Erase" }));

        await waitFor(() => {
            expect(toast.error).toHaveBeenCalledTimes(1);
        });

        const [, options] = toast.error.mock.calls[0] as [string, { action: { onClick: () => void } }];

        options.action.onClick();

        await waitFor(() => {
            expect(harness.erase).toHaveBeenCalledTimes(2);
        });

        // The same toast pressed again while that erase runs: no second request, and the button waits too.
        options.action.onClick();

        expect(harness.erase).toHaveBeenCalledTimes(2);
        expect(screen.getByRole("button", { name: "Erase retired memories" }).hasAttribute("disabled")).toBe(true);

        await act(async () => {
            running.finish({ deleted: 1, done: true, left: 0 });
        });

        expect(harness.erase).toHaveBeenCalledTimes(2);
    });

    it("drops a cursor that failed twice in a row, so the next erase starts from the first row", async () => {
        const user = userEvent.setup();

        harness.stats = { ...harness.stats, retired: 1 };
        harness.erase.mockResolvedValueOnce({ cursor: "stuck-here", deleted: 0, done: false, left: 1 });
        harness.erase.mockRejectedValueOnce(new Error("refused"));
        harness.erase.mockRejectedValueOnce(new Error("refused"));
        renderSettings();

        await user.click(await screen.findByRole("button", { name: "Erase retired memories" }));
        await user.click(await screen.findByRole("button", { name: "Erase" }));

        const retryFrom = async (toastIndex: number, calls: number): Promise<void> => {
            await waitFor(() => {
                expect(toast.error).toHaveBeenCalledTimes(toastIndex + 1);
            });
            (toast.error.mock.calls[toastIndex] as [string, { action: { onClick: () => void } }])[1].action.onClick();
            await waitFor(() => {
                expect(harness.erase).toHaveBeenCalledTimes(calls);
            });
        };

        // Two failures in a row from "stuck-here"; the second failure's Try again starts from the first row.
        await retryFrom(0, 2);
        await retryFrom(1, 3);
        await retryFrom(2, 4);

        // So does the button.
        await user.click(await screen.findByRole("button", { name: "Erase retired memories" }));
        await user.click(await screen.findByRole("button", { name: "Erase" }));

        await waitFor(() => {
            expect(harness.erase).toHaveBeenCalledTimes(5);
        });
        expect(harness.erase.mock.calls.map(([variables]) => variables)).toStrictEqual([
            { cursor: undefined },
            { cursor: "stuck-here" },
            { cursor: "stuck-here" },
            {},
            { cursor: undefined },
        ]);
    });

    it("leaves an earlier stop's Try again inert once a later erase finished, and dismisses its toast", async () => {
        const user = userEvent.setup();

        harness.stats = { ...harness.stats, retired: 1 };
        harness.erase.mockResolvedValueOnce({ cursor: "old-stop", deleted: 0, done: false, left: 1 });
        renderSettings();

        await user.click(await screen.findByRole("button", { name: "Erase retired memories" }));
        await user.click(await screen.findByRole("button", { name: "Erase" }));

        await waitFor(() => {
            expect(toast.error).toHaveBeenCalledTimes(1);
        });

        // A second erase, from the button, finishes.
        await user.click(await screen.findByRole("button", { name: "Erase retired memories" }));
        await user.click(await screen.findByRole("button", { name: "Erase" }));

        await waitFor(() => {
            expect(toast.success).toHaveBeenCalledTimes(1);
        });
        expect(toast.dismiss).toHaveBeenCalledWith("toast-id");

        // The first stop's toast, pressed now, starts nothing.
        (toast.error.mock.calls[0] as [string, { action: { onClick: () => void } }])[1].action.onClick();

        expect(harness.erase).toHaveBeenCalledTimes(2);
    });
    it("gives the buttons and the confirmation's actions a 44 px hit area on a touch screen", async () => {
        const user = userEvent.setup();

        harness.stats = { ...harness.stats, retired: 1 };
        renderSettings();

        const trigger = await screen.findByRole("button", { name: "Erase retired memories" });
        // Read before the confirmation opens, which hides the rest of the page from the accessibility tree.
        const clearTrigger = screen.getByRole("button", { name: "Clear all memories" });

        await user.click(trigger);

        for (const button of [trigger, clearTrigger, await screen.findByRole("button", { name: "Erase" }), screen.getByRole("button", { name: "Cancel" })]) {
            expect(button.className).toContain("any-pointer-coarse:min-h-11");
            expect(button.className).toContain("any-pointer-coarse:min-w-11");
        }
    });

    it("starts no Clear all from a toast while an erase runs", async () => {
        harness.stats = { ...harness.stats, retired: 1 };
        harness.clear.mockResolvedValueOnce({ deleted: 0, done: false, left: 1 });

        const erase = held<EraseResult>();

        harness.erase.mockImplementationOnce(async () => await erase.promise);
        renderSettings();

        await clearAll();
        await waitFor(() => {
            expect(toast.error).toHaveBeenCalledTimes(1);
        });

        await eraseRetired();
        await waitFor(() => {
            expect(harness.erase).toHaveBeenCalledTimes(1);
        });

        // Settled first: a request would reach the server a few microtasks after the press.
        await act(async () => {
            pressTryAgain(0);
        });

        expect(harness.clear).toHaveBeenCalledTimes(1);

        await act(async () => {
            erase.finish({ deleted: 1, done: true, left: 0 });
        });
    });

    it("starts no erase from a toast while a Clear all runs", async () => {
        harness.stats = { ...harness.stats, retired: 1 };
        harness.erase.mockResolvedValueOnce({ cursor: "stopped-here", deleted: 0, done: false, left: 1 });

        const clear = held<{ deleted: number; done: boolean; left: number | null }>();

        harness.clear.mockImplementationOnce(async () => await clear.promise);
        renderSettings();

        await eraseRetired();
        await waitFor(() => {
            expect(toast.error).toHaveBeenCalledTimes(1);
        });

        await clearAll();
        await waitFor(() => {
            expect(harness.clear).toHaveBeenCalledTimes(1);
        });

        // Settled first: a request would reach the server a few microtasks after the press.
        await act(async () => {
            pressTryAgain(0);
        });

        expect(harness.erase).toHaveBeenCalledTimes(1);

        await act(async () => {
            clear.finish({ deleted: 1, done: true, left: 0 });
        });
    });

    it("closes a stopped erase's toast as soon as a new erase starts", async () => {
        harness.stats = { ...harness.stats, retired: 1 };
        harness.erase.mockResolvedValueOnce({ cursor: "stopped-here", deleted: 0, done: false, left: 1 });

        const erase = held<EraseResult>();

        harness.erase.mockImplementationOnce(async () => await erase.promise);
        renderSettings();

        await eraseRetired();
        await waitFor(() => {
            expect(toast.error).toHaveBeenCalledTimes(1);
        });

        pressTryAgain(0);

        // Still running, and the toast it came from is already closed.
        await waitFor(() => {
            expect(toast.dismiss).toHaveBeenCalledWith("toast-id");
        });
        expect(toast.success).not.toHaveBeenCalled();

        await act(async () => {
            erase.finish({ deleted: 1, done: true, left: 0 });
        });
    });

    it("says nothing is left, and offers no Try again, when an erase stops with no retired memory left", async () => {
        harness.stats = { ...harness.stats, retired: 3 };
        harness.erase.mockResolvedValueOnce({ cursor: "stopped-here", deleted: 3, done: false, left: 0 });
        renderSettings();

        await eraseRetired();

        await waitFor(() => {
            expect(toast.success).toHaveBeenCalledWith("Erased 3 retired memories. None are left.");
        });
        expect(toast.error).not.toHaveBeenCalled();

        // Nothing to go on from: the next erase starts from the first row.
        await eraseRetired();

        await waitFor(() => {
            expect(harness.erase).toHaveBeenCalledTimes(2);
        });
        expect(harness.erase.mock.calls[1]?.[0]).toStrictEqual({ cursor: undefined });
    });

    it("sends a desktop notice when an erase finishes or stops", async () => {
        harness.stats = { ...harness.stats, retired: 1 };
        harness.erase.mockResolvedValueOnce({ cursor: "stopped-here", deleted: 0, done: false, left: 1 });
        renderSettings();

        await eraseRetired();

        await waitFor(() => {
            expect(native.notifyNative).toHaveBeenCalledWith({ title: "Erasing retired memories stopped" });
        });

        pressTryAgain(0);

        await waitFor(() => {
            expect(native.notifyNative).toHaveBeenLastCalledWith({ title: "Retired memories erased" });
        });
    });

    it("names the retired count without a + when only the current memories' read was capped", async () => {
        const user = userEvent.setup();

        harness.stats = { ...harness.stats, capped: true, retired: 4, retiredCapped: false, total: 2000 };
        renderSettings();

        await user.click(await screen.findByRole("button", { name: "Erase retired memories" }));

        expect(await screen.findByText(FOUR_RETIRED_CONFIRMATION)).toBeTruthy();
    });
});

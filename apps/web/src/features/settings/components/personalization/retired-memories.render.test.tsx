/**
 * The retired list reads nothing until opened, says why and when each memory was retired, and "Bring back" makes one
 * current again: the list is read again from its first page, focus moves to the section's visible toggle, and a
 * failure is shown on the row.
 */
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RetiredMemoryData } from "./retired-memories";
import RetiredMemories from "./retired-memories";

const harness = vi.hoisted(() => {
    return {
        bringBack: vi.fn((_args: { memoryId: string }): Promise<null> => Promise.resolve(null)),
        /** While set, the page with this cursor answers only once `release` is called. */
        held: undefined as { cursor: string | null; release: () => void; wait: Promise<void> } | undefined,
        listRequests: 0,
        /** The cursor of each page read, in order (`first` for the first page). */
        requested: [] as string[],
        /** What the server answers for each page, by its cursor (`first` for the first page). */
        pages: {} as Record<string, { continueCursor: string | null; isDone: boolean; page: RetiredMemoryData[] }>,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: {
                    date: (value: Date, format: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { ...format, timeZone: "UTC" }).format(value),
                },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                memory: {
                    retired: {
                        bringBackMemory: {
                            mutationOptions: () => {
                                return { mutationFn: harness.bringBack };
                            },
                        },
                        listRetiredMemories: {
                            queryKey: (args: unknown) => ["retired", args],
                            queryOptions: (args: { paginationOpts: { cursor: string | null } }) => {
                                return {
                                    queryFn: async () => {
                                        harness.listRequests += 1;
                                        harness.requested.push(args.paginationOpts.cursor ?? "first");

                                        if (harness.held?.cursor === args.paginationOpts.cursor) {
                                            await harness.held.wait;
                                        }

                                        return harness.pages[args.paginationOpts.cursor ?? "first"];
                                    },
                                    queryKey: ["retired", args],
                                    retry: false,
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const RETIRED_HEADING = "Retired memories";
const TEA: RetiredMemoryData = {
    _id: "m1",
    canBringBack: true,
    fromBot: false,
    memory: "Likes tea",
    retiredAt: Date.UTC(2026, 10, 20, 12),
    retiredReason: "revised",
    successor: "Likes green tea",
};
const COLD: RetiredMemoryData = {
    _id: "m2",
    canBringBack: true,
    fromBot: false,
    memory: "Has a cold",
    retiredAt: Date.UTC(2026, 10, 10, 12),
};
/** The Bring back button of the first row, "Likes tea". */
const TEA_BUTTON = { description: "Likes tea", name: "Bring back" };

/** The list on `client`, as Memory settings renders it after `readCount` changes. */
const listAt = (client: QueryClient, readCount: number) => (
    <QueryClientProvider client={client}>
        <RetiredMemories onBroughtBack={vi.fn()} readCount={readCount} />
    </QueryClientProvider>
);

const renderList = (onBroughtBack: () => void = vi.fn()): void => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });

    render(
        <QueryClientProvider client={client}>
            <RetiredMemories onBroughtBack={onBroughtBack} readCount={0} />
        </QueryClientProvider>,
    );
};

beforeEach(() => {
    harness.listRequests = 0;
    harness.requested = [];
    harness.held = undefined;
    harness.bringBack.mockReset();
    harness.bringBack.mockResolvedValue(null);
    harness.pages = { first: { continueCursor: null, isDone: true, page: [TEA, COLD] } };
});

afterEach(() => {
    vi.clearAllMocks();
});

describe("RetiredMemories", () => {
    it("reads nothing until opened, then shows each memory with its reason, date and replacement", async () => {
        const user = userEvent.setup();

        renderList();

        expect(harness.listRequests).toBe(0);

        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        expect(await screen.findByText("Likes tea")).toBeTruthy();
        expect(screen.getByText("Replaced by a newer version · Nov 20, 2026")).toBeTruthy();
        expect(screen.getByText("Now remembered as: Likes green tea")).toBeTruthy();
        expect(screen.getByText("Retired (reason not recorded) · Nov 10, 2026")).toBeTruthy();
        // Every row that can come back has the same button: bringing one back leaves the current version as it is.
        expect(screen.getAllByRole("button", { name: "Bring back" })).toHaveLength(2);
    });

    it("lets a keyboard scroll the list: the region is named by the section and takes focus", async () => {
        const user = userEvent.setup();

        renderList();
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        const region = await screen.findByRole("region", { name: RETIRED_HEADING });

        region.focus();

        // eslint-disable-next-line testing-library/no-node-access -- that the region takes keyboard focus is what this asserts
        expect(document.activeElement).toBe(region);
    });

    it("gives the section toggle, Bring back and Show more a 44 px hit area on a touch screen", async () => {
        const user = userEvent.setup();

        harness.pages = {
            c1: { continueCursor: null, isDone: true, page: [COLD] },
            first: { continueCursor: "c1", isDone: false, page: [TEA] },
        };
        renderList();

        const toggle = screen.getByRole("button", { name: RETIRED_HEADING });

        await user.click(toggle);

        const buttons = [toggle, await screen.findByRole("button", TEA_BUTTON), await screen.findByRole("button", { name: "Show more" })];

        for (const button of buttons) {
            expect(button.className).toContain("any-pointer-coarse:min-h-11");
            expect(button.className).toContain("any-pointer-coarse:min-w-11");
        }
    });

    it("gives the retry button of a page that failed to load a 44 px hit area on a touch screen", async () => {
        const user = userEvent.setup();

        harness.pages = {};
        renderList();

        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        const retry = await screen.findByRole("button", { name: "Try again" });

        expect(retry.className).toContain("any-pointer-coarse:min-h-11");
        expect(retry.className).toContain("any-pointer-coarse:min-w-11");
    });

    it("describes each Bring back button by its own memory's text", async () => {
        const user = userEvent.setup();

        renderList();
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        expect(await screen.findByRole("button", TEA_BUTTON)).toBeTruthy();
        expect(screen.getByRole("button", { description: "Has a cold", name: "Bring back" })).toBeTruthy();
    });

    it("brings one back: the list is read again, focus moves to the section's toggle, and the current list is read again", async () => {
        const user = userEvent.setup();

        const onBroughtBack = vi.fn();

        renderList(onBroughtBack);
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        const first = await screen.findByRole("button", TEA_BUTTON);

        harness.pages = { first: { continueCursor: null, isDone: true, page: [COLD] } };
        // A click focuses the button it lands on.
        first.focus();
        await user.click(first);

        await waitFor(() => {
            expect(screen.queryByText("Likes tea")).toBeNull();
        });

        expect(harness.bringBack.mock.calls[0]?.[0]).toStrictEqual({ memoryId: "m1" });
        expect(onBroughtBack).toHaveBeenCalledTimes(1);
        // eslint-disable-next-line testing-library/no-node-access -- where focus lands after the row leaves is what this asserts
        expect(document.activeElement).toBe(screen.getByRole("button", { name: RETIRED_HEADING }));
        expect(await screen.findByText("Has a cold")).toBeTruthy();
        await waitFor(() => {
            expect(screen.getByRole("status").textContent).toBe("Memory brought back.");
        });
    });

    it("announces every bring-back, the second as well as the first", async () => {
        const user = userEvent.setup();

        renderList();
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        harness.pages = { first: { continueCursor: null, isDone: true, page: [COLD] } };
        await user.click(await screen.findByRole("button", TEA_BUTTON));

        const status = await screen.findByText("Memory brought back.");
        const heard: string[] = [];
        const observer = new MutationObserver(() => {
            heard.push(status.textContent ?? "");
        });

        observer.observe(status, { characterData: true, childList: true, subtree: true });
        harness.pages = { first: { continueCursor: null, isDone: true, page: [] } };
        await user.click(await screen.findByRole("button", { name: "Bring back" }));

        await waitFor(() => {
            expect(heard.at(-1)).toBe("Memory brought back.");
        });

        observer.disconnect();

        // The region was emptied and filled again, so the second bring-back is read out too.
        expect(heard).toContain("");
    });

    it("leaves focus where the person moved it while a bring-back ran", async () => {
        const user = userEvent.setup();

        let resolveBringBack = (_value: null): void => undefined;

        harness.bringBack.mockImplementation(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the app's TypeScript lib has no Promise.withResolvers yet
                await new Promise<null>((resolve) => {
                    resolveBringBack = resolve;
                }),
        );

        const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });

        render(
            <>
                <button type="button">Enable memory</button>
                {listAt(client, 0)}
            </>,
        );
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        const bringBack = await screen.findByRole("button", TEA_BUTTON);

        bringBack.focus();
        await user.click(bringBack);

        await waitFor(() => {
            expect(harness.bringBack).toHaveBeenCalled();
        });

        // The person tabs on while the request runs.
        const elsewhere = screen.getByRole("button", { name: "Enable memory" });

        elsewhere.focus();
        harness.pages = { first: { continueCursor: null, isDone: true, page: [COLD] } };
        resolveBringBack(null);

        await waitFor(() => {
            expect(screen.queryByText("Likes tea")).toBeNull();
        });

        // eslint-disable-next-line testing-library/no-node-access -- where keyboard focus stays is what this asserts
        expect(document.activeElement).toBe(elsewhere);
    });

    it("shows a memory brought back and retired again since, as the server lists it", async () => {
        const user = userEvent.setup();

        renderList();
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        // Retired again since: the same memory, never confirmed after it came back, on a later day.
        harness.pages = {
            first: {
                continueCursor: null,
                isDone: true,
                page: [{ ...TEA, retiredAt: Date.UTC(2026, 10, 27, 12), retiredReason: "unconfirmed" }],
            },
        };
        await user.click(await screen.findByRole("button", TEA_BUTTON));

        expect(await screen.findByText("Not confirmed in 60 days · Nov 27, 2026")).toBeTruthy();
        expect(screen.getByText("Likes tea")).toBeTruthy();
    });

    it("starts paging over from the first page after a bring-back, so no row is skipped or repeated", async () => {
        const user = userEvent.setup();

        harness.pages = {
            c1: { continueCursor: null, isDone: true, page: [COLD] },
            first: { continueCursor: "c1", isDone: false, page: [TEA] },
        };
        renderList();
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));
        await user.click(await screen.findByRole("button", { name: "Show more" }));
        await screen.findByText("Has a cold");

        // The row moved up a page once Tea left the list.
        harness.pages = { first: { continueCursor: null, isDone: true, page: [COLD] } };
        await user.click(screen.getByRole("button", TEA_BUTTON));

        await waitFor(() => {
            expect(screen.queryByText("Likes tea")).toBeNull();
        });

        expect(await screen.findAllByText("Has a cold")).toHaveLength(1);
        expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    });

    it("reads the open list again after a change elsewhere on the page", async () => {
        const user = userEvent.setup();

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const view = render(
            <QueryClientProvider client={client}>
                <RetiredMemories onBroughtBack={vi.fn()} readCount={0} />
            </QueryClientProvider>,
        );

        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));
        await screen.findByText("Likes tea");
        harness.pages = { first: { continueCursor: null, isDone: true, page: [] } };
        view.rerender(
            <QueryClientProvider client={client}>
                <RetiredMemories onBroughtBack={vi.fn()} readCount={1} />
            </QueryClientProvider>,
        );

        expect(await screen.findByText("No retired memories.")).toBeTruthy();
        expect(harness.listRequests).toBe(2);
    });

    it('keeps focus on "Show more" while the next page loads, and moves it to the last page\'s first row once the button goes', async () => {
        const user = userEvent.setup();

        const LATER: RetiredMemoryData = { ...COLD, _id: "m3", memory: "Owns a bike" };
        let release = (): void => undefined;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the app's TypeScript lib has no Promise.withResolvers yet
        const wait = new Promise<void>((resolve) => {
            release = resolve;
        });

        harness.pages = {
            c1: { continueCursor: "c2", isDone: false, page: [COLD] },
            c2: { continueCursor: null, isDone: true, page: [LATER] },
            first: { continueCursor: "c1", isDone: false, page: [TEA] },
        };
        harness.held = { cursor: "c1", release, wait };
        renderList();
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        const more = await screen.findByRole("button", { name: "Show more" });

        more.focus();
        await user.click(more);

        // Loading: the same button is still there, busy, and keeps focus.
        expect(await screen.findByRole("button", { name: "Loading retired memories…" })).toBe(more);
        // eslint-disable-next-line testing-library/no-node-access -- where keyboard focus stays is what this asserts
        expect(document.activeElement).toBe(more);

        release();
        await screen.findByText("Has a cold");

        // More pages are left: focus is still on the button.
        // eslint-disable-next-line testing-library/no-node-access -- where keyboard focus stays is what this asserts
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show more" }));

        await user.click(screen.getByRole("button", { name: "Show more" }));
        await screen.findByText("Owns a bike");

        await waitFor(() => {
            expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
        });

        const lastRowButtons = screen.getAllByRole("button", { name: "Bring back" });

        // eslint-disable-next-line testing-library/no-node-access -- where keyboard focus lands is what this asserts
        expect(document.activeElement).toBe(lastRowButtons.at(-1));
    });

    it("leaves focus where the person moved it while the last page loaded", async () => {
        const user = userEvent.setup();

        let release = (): void => undefined;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the app's TypeScript lib has no Promise.withResolvers yet
        const wait = new Promise<void>((resolve) => {
            release = resolve;
        });

        harness.pages = {
            c1: { continueCursor: null, isDone: true, page: [COLD] },
            first: { continueCursor: "c1", isDone: false, page: [TEA] },
        };
        harness.held = { cursor: "c1", release, wait };
        renderList();
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        const more = await screen.findByRole("button", { name: "Show more" });

        more.focus();
        await user.click(more);
        await screen.findByRole("button", { name: "Loading retired memories…" });

        // The person moves on to the section toggle while the page loads.
        const toggle = screen.getByRole("button", { name: RETIRED_HEADING });

        toggle.focus();
        release();
        await screen.findByText("Has a cold");

        // eslint-disable-next-line testing-library/no-node-access -- where keyboard focus stays is what this asserts
        expect(document.activeElement).toBe(toggle);
    });

    it("reads a later page again after the list starts over, so a memory deleted meanwhile is gone", async () => {
        const user = userEvent.setup();

        // The app's query client keeps an answer fresh for 30 seconds; this one does too.
        const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
        const view = (readCount: number) => listAt(client, readCount);

        harness.pages = {
            c1: { continueCursor: null, isDone: true, page: [COLD] },
            first: { continueCursor: "c1", isDone: false, page: [TEA] },
        };

        const { rerender } = render(view(0));

        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));
        await user.click(await screen.findByRole("button", { name: "Show more" }));
        await screen.findByText("Has a cold");

        // The memory behind "Has a cold" is deleted, with its older versions: the page shows the list from the start.
        const BIKE: RetiredMemoryData = { ...COLD, _id: "m5", memory: "Owns a bike" };

        harness.pages = { ...harness.pages, c1: { continueCursor: null, isDone: true, page: [BIKE] } };
        rerender(view(1));
        await user.click(await screen.findByRole("button", { name: "Show more" }));

        // The second page is read again: what it holds now shows, and the deleted memory does not.
        expect(await screen.findByText("Owns a bike")).toBeTruthy();
        expect(screen.queryByText("Has a cold")).toBeNull();
    });

    it("does not page from a cached first page while it is read again after the list started over", async () => {
        const user = userEvent.setup();

        const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
        const view = (readCount: number) => listAt(client, readCount);

        harness.pages = {
            c1: { continueCursor: null, isDone: true, page: [COLD] },
            first: { continueCursor: "c1", isDone: false, page: [TEA] },
        };

        const { rerender } = render(view(0));

        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));
        await screen.findByRole("button", { name: "Show more" });

        // A change elsewhere: the list starts over, and the first page is read again while its old copy shows. The new
        // first page ends at another cursor.
        let release = (): void => undefined;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the app's TypeScript lib has no Promise.withResolvers yet
        const wait = new Promise<void>((resolve) => {
            release = resolve;
        });

        harness.held = { cursor: null, release, wait };
        harness.pages = {
            c2: { continueCursor: null, isDone: true, page: [COLD] },
            first: { continueCursor: "c2", isDone: false, page: [TEA] },
        };
        rerender(view(1));

        const waiting = await screen.findByRole("button", { name: "Loading retired memories…" });

        await user.click(waiting);
        release();
        await user.click(await screen.findByRole("button", { name: "Show more" }));
        await screen.findByText("Has a cold");

        expect(harness.requested).not.toContain("c1");
        expect(harness.requested.at(-1)).toBe("c2");
    });

    it('reads each page once: "Show more" fetches the next page, and the page shows that answer', async () => {
        const user = userEvent.setup();

        harness.pages = {
            c1: { continueCursor: null, isDone: true, page: [COLD] },
            first: { continueCursor: "c1", isDone: false, page: [TEA] },
        };
        renderList();
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));
        await user.click(await screen.findByRole("button", { name: "Show more" }));
        await screen.findByText("Has a cold");

        expect(harness.listRequests).toBe(2);
    });

    it("reads no loaded page again on its own when the window regains focus or the connection comes back", async () => {
        const user = userEvent.setup();

        harness.pages = {
            c1: { continueCursor: null, isDone: true, page: [COLD] },
            first: { continueCursor: "c1", isDone: false, page: [TEA] },
        };
        renderList();
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));
        await user.click(await screen.findByRole("button", { name: "Show more" }));
        await screen.findByText("Has a cold");

        // A page read again alone would move its boundary under the next page's cursor.
        await act(async () => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
            onlineManager.setOnline(false);
            onlineManager.setOnline(true);
            // A refetch would start on a later tick.
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });

        expect(harness.requested).toStrictEqual(["first", "c1"]);
    });

    it("moves focus to the last row when the last page holds only secret-only rows", async () => {
        const user = userEvent.setup();

        const SECRET: RetiredMemoryData = { ...COLD, _id: "m4", canBringBack: false, memory: "" };

        harness.pages = {
            c1: { continueCursor: null, isDone: true, page: [SECRET] },
            first: { continueCursor: "c1", isDone: false, page: [TEA] },
        };
        renderList();
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        const more = await screen.findByRole("button", { name: "Show more" });

        more.focus();
        await user.click(more);

        await screen.findByText("Contains only a secret, can't be restored");

        const secretRow = screen.getAllByRole("listitem").at(-1);

        // eslint-disable-next-line testing-library/no-node-access -- where keyboard focus lands is what this asserts
        expect(document.activeElement).toBe(secretRow);
    });

    it("shows a secret-only memory without its text or a button, and says why", async () => {
        const user = userEvent.setup();

        harness.pages = {
            first: {
                continueCursor: null,
                isDone: true,
                page: [{ _id: "m3", canBringBack: false, fromBot: false, memory: "", retiredAt: Date.UTC(2026, 10, 12, 12) }],
            },
        };
        renderList();
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        expect(await screen.findByText("Contains only a secret, can't be restored")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Bring back" })).toBeNull();
    });

    it("keeps the row and says so when bringing it back fails", async () => {
        const user = userEvent.setup();

        harness.bringBack.mockRejectedValue(new Error("rate limited"));
        const onBroughtBack = vi.fn();

        renderList(onBroughtBack);
        await user.click(screen.getByRole("button", { name: RETIRED_HEADING }));

        const first = await screen.findByRole("button", TEA_BUTTON);

        await user.click(first);

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("This memory could not be brought back. Please try again in a moment.");
        expect(screen.getByText("Likes tea")).toBeTruthy();
        expect(onBroughtBack).not.toHaveBeenCalled();
    });
});

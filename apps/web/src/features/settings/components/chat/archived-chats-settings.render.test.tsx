/* eslint-disable testing-library/no-node-access -- focus placement (document.activeElement) is what these tests assert */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ArchivedChat as Row } from "@/features/settings/hooks/use-archived-chats";

import ArchivedChatsSettings from "./archived-chats-settings";

interface Page {
    continueCursor: string | null;
    isDone: boolean;
    page: Row[];
    scanned: number;
}

const state = vi.hoisted(() => {
    return {
        close: vi.fn(),
        keep: vi.fn(),
        query: vi.fn(),
        showError: vi.fn(),
        toastSuccess: vi.fn(),
        updateThread: vi.fn(),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/core/macro", () => {
    return {
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, onClick, params, to }: { children: ReactNode; onClick?: () => void; params: { threadId: string }; to: string }) => (
            <a
                href={to.replace("$threadId", () => params.threadId)}
                onClick={(event) => {
                    // jsdom cannot navigate; the click is only to see Settings close.
                    event.preventDefault();
                    onClick?.();
                }}
            >
                {children}
            </a>
        ),
    };
});

vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: state.toastSuccess } };
});

vi.mock("@/lib/toast", () => {
    return { showError: state.showError };
});

vi.mock("@/features/layout/hooks/use-ui-state", () => {
    return {
        useModalState: () => {
            return { close: state.close };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-threads", () => {
    return { useUpdateThread: () => state.updateThread };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-1" } } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    archive_retention: {
                        keepArchivedChat: {
                            mutationOptions: (options: object) => {
                                return { ...options, mutationFn: state.keep };
                            },
                        },
                    },
                },
            };
        },
        useLunora: () => {
            return { query: state.query };
        },
    };
});

const row = (threadId: string, fields: Partial<Row> = {}): Row => {
    return { archivedAt: Date.UTC(2026, 10, 1), isLocked: false, threadId, title: `Chat ${threadId}`, ...fields };
};

const page = (rows: Row[], fields: Partial<Page> = {}): Page => {
    return { continueCursor: null, isDone: true, page: rows, scanned: rows.length, ...fields };
};

const renderSettings = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    return render(
        <QueryClientProvider client={client}>
            <ArchivedChatsSettings />
        </QueryClientProvider>,
    );
};

const status = () => screen.getByRole("status").textContent;

/** Steps the fake clock past the search box's 300 ms pause. */
const waitPastDebounce = async () => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
    });
};

/** The debounce is stepped by hand; the clock also follows real time so Testing Library's polling still runs. */
const startDebounceClock = () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
};

beforeEach(() => {
    state.close.mockReset();
    state.query.mockReset();
    state.showError.mockReset();
    state.toastSuccess.mockReset();
    state.updateThread.mockReset();
    state.updateThread.mockResolvedValue("ok");
});

afterEach(() => {
    vi.useRealTimers();
});

describe("ArchivedChatsSettings", () => {
    it("lists the archived chats with where each one lives, and says how many", async () => {
        state.query.mockResolvedValue(
            page([row("a", { computerName: "Studio Laptop", folder: "/home/ada/billing", projectTitle: "Billing" }), row("b", { archivedAt: undefined })]),
        );
        renderSettings();

        expect(await screen.findByRole("link", { name: "Chat a" })).toBeTruthy();
        expect(screen.getByText("Billing · /home/ada/billing · Studio Laptop")).toBeTruthy();
        expect(status()).toBe("2 archived chats");
    });

    it("labels the search box and says what it searches", async () => {
        state.query.mockResolvedValue(page([row("a")]));
        renderSettings();

        const box = await screen.findByRole("searchbox", { name: "Search archived chats" });

        expect(box.getAttribute("aria-describedby")).toBeTruthy();
        expect(screen.getByText("Searches the title, project name, folder path and computer name.")).toBeTruthy();
    });

    it("asks the server for the search once typing pauses, and counts the matches", async () => {
        const user = startDebounceClock();

        state.query.mockImplementation(async (_reference: unknown, args: { query?: string }) =>
            page(args.query === "laptop" ? [row("b", { computerName: "Studio Laptop" })] : [row("a"), row("b")]),
        );
        renderSettings();
        await screen.findByRole("link", { name: "Chat a" });
        await user.type(screen.getByRole("searchbox"), "laptop");
        await waitPastDebounce();

        await waitFor(() => expect(status()).toBe("1 matching chat"));

        expect(screen.queryByRole("link", { name: "Chat a" })).toBeNull();
        // One request per pause: the unfiltered first read and the search, never one per key.
        expect(state.query).toHaveBeenCalledTimes(2);
        expect(state.query.mock.calls[1]?.[1]).toMatchObject({ paginationOpts: { cursor: null, numItems: 100 }, query: "laptop" });
    });

    it("says there is nothing archived, and that a search matched nothing", async () => {
        const user = startDebounceClock();

        state.query.mockResolvedValue(page([]));
        renderSettings();

        expect(await screen.findByText("No archived chats yet.")).toBeTruthy();

        await user.type(screen.getByRole("searchbox"), "zzz");
        await waitPastDebounce();

        expect(await screen.findByText("No archived chats match “zzz”.")).toBeTruthy();
    });

    it("shows a busy state while the first page loads", async () => {
        state.query.mockReturnValue(
            new Promise(() => {
                // Never settles: the list stays loading.
            }),
        );
        renderSettings();

        expect(await screen.findByText("Loading archived chats")).toBeTruthy();
        expect(screen.queryByRole("list")).toBeNull();
    });

    it("offers a retry when the list cannot load", async () => {
        const user = userEvent.setup();

        state.query.mockRejectedValueOnce(new Error("down")).mockResolvedValue(page([row("a")]));
        renderSettings();

        expect(await screen.findByText("Could not load archived chats.")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Try Again" }));

        expect(await screen.findByRole("link", { name: "Chat a" })).toBeTruthy();
    });

    it("says when older chats were not read, and reads the next page on request", async () => {
        const user = userEvent.setup();

        state.query
            .mockResolvedValueOnce(page([row("a")], { continueCursor: "cursor-1", isDone: false }))
            .mockResolvedValueOnce(page([row("b")], { isDone: true }));
        renderSettings();
        await screen.findByRole("link", { name: "Chat a" });

        expect(status()).toBe("1 archived chat. More archived chats are available.");

        await user.click(screen.getByRole("button", { name: "Show more" }));

        expect(await screen.findByRole("link", { name: "Chat b" })).toBeTruthy();
        expect(state.query.mock.calls[1]?.[1]).toMatchObject({ paginationOpts: { cursor: "cursor-1" } });
        expect(status()).toBe("2 archived chats");
    });

    it("unarchives a chat, drops its row and moves focus to the next row's button", async () => {
        const user = userEvent.setup();

        state.query.mockResolvedValue(page([row("a"), row("b"), row("c")]));
        renderSettings();

        await user.click(await screen.findByRole("button", { name: "Unarchive Chat a" }));

        await waitFor(() => expect(screen.queryByRole("link", { name: "Chat a" })).toBeNull());

        expect(state.updateThread).toHaveBeenCalledWith({ status: "active", threadId: "a" });
        expect(state.toastSuccess).toHaveBeenCalledWith("Chat unarchived");
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Unarchive Chat b" })));
    });

    it("moves focus to the search box after the last row is unarchived", async () => {
        const user = userEvent.setup();

        state.query.mockResolvedValue(page([row("a")]));
        renderSettings();

        await user.click(await screen.findByRole("button", { name: "Unarchive Chat a" }));

        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("searchbox")));
    });

    it("keeps the row and reports the refusal when the unarchive fails", async () => {
        const user = userEvent.setup();

        state.query.mockResolvedValue(page([row("a")]));
        state.updateThread.mockRejectedValue(new Error("refused"));
        renderSettings();

        await user.click(await screen.findByRole("button", { name: "Unarchive Chat a" }));

        await waitFor(() => expect(state.showError).toHaveBeenCalled());

        expect(screen.getByRole("link", { name: "Chat a" })).toBeTruthy();
        expect((screen.getByRole("button", { name: "Unarchive Chat a" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("lists a locked chat as locked, with no title and nothing to restore it with", async () => {
        state.query.mockResolvedValue(page([row("a", { isLocked: true, title: undefined })]));
        renderSettings();

        await screen.findByRole("link", { name: "Locked chat" });

        const item = screen.getByRole("listitem");

        expect(within(item).queryByRole("button")).toBeNull();
        expect(within(item).getByText("Unlock this chat to restore it.")).toBeTruthy();
    });

    it("marks a chat the person kept from deletion, a locked one too, and lets them take that back", async () => {
        const user = userEvent.setup();

        state.keep.mockResolvedValue(null);
        state.query.mockResolvedValue(page([row("a", { isKept: true }), row("b"), row("c", { isKept: true, isLocked: true, title: undefined })]));
        renderSettings();

        expect(await screen.findAllByText("Kept from deletion")).toHaveLength(2);
        expect(screen.getByRole("button", { name: "Allow deletion of Locked chat" })).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Allow deletion of Chat a" }));

        await waitFor(() => expect(state.keep.mock.calls[0]?.[0]).toStrictEqual({ keep: false, threadId: "a" }));
        // The list is read again, so the mark goes.
        await waitFor(() => expect(state.query).toHaveBeenCalledTimes(2));
    });

    it("closes Settings when a chat is opened", async () => {
        const user = userEvent.setup();

        state.query.mockResolvedValue(page([row("a")]));
        renderSettings();
        await user.click(await screen.findByRole("link", { name: "Chat a" }));

        expect(state.close).toHaveBeenCalled();
    });
});

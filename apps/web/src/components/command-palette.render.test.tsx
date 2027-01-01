/**
 * Message search in the command palette: it waits for two characters and a
 * pause in typing, shows its hits below the thread-title groups, and opens the
 * hit's thread at the message.
 */

import { MutationObserver, QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { exactClockUser } from "@/lib/exact-clock-user-test-kit";

import { useCommandDialogStore } from "./command-dialog-store";
import GlobalCommandPalette from "./command-palette";

const harness = vi.hoisted(() => {
    return {
        confirmBeforeDelete: true,
        copyChatLink: vi.fn(),
        copyMarkdown: vi.fn(),
        // Set by the delete-confirmation tests; `undefined` keeps the thread manager's delete unavailable, as before them.
        /** The chat the palette acts on; `undefined` shows no current-thread actions. */
        currentThreadId: undefined as string | undefined,
        deleteBranch: undefined as undefined | ReturnType<typeof vi.fn>,
        handleUnpinThread: vi.fn(),
        navigate: vi.fn(),
        updateThread: vi.fn(),
        scrollToMessage: vi.fn(),
        switchToBranch: vi.fn(),
        searchArgs: [] as unknown[],
        /** The thread rows the palette lists; a test may replace them. */
        threads: [{ _id: "thread-1", status: "active", title: "Alpha plan" }] as Record<string, unknown>[],
        /** Whether the thread list has more pages than the palette loaded. */
        hasMore: false,
        /** What the meaning search returns for any query; a test may replace it. */
        meaning: [] as Record<string, unknown>[],
        meaningArgs: [] as unknown[],
        /** Whether the meaning search is refused, as a rate limit would. */
        meaningFails: false,
        /** Whether the account's model rules refuse the meaning search's embedding model. */
        meaningRefused: false,
        /** The project rows the palette lists; a test may replace them. */
        projects: [] as { _id: string; title: string }[],
        /** Whether the project list has more pages than the palette loaded. */
        projectsHasMore: false,
        /** Whether the project list read fails. */
        projectsFail: false,
        /** What the pull request lookup returns for any query; a test may replace it. */
        linked: [] as Record<string, unknown>[],
        linkedArgs: [] as unknown[],
        /** The signed-in account; a test may switch it. */
        userId: "user-1",
        /** The chats under "Needs you"; a test may replace them. */
        waiting: [] as string[],
    };
});

// An admin impersonating the owner hides the chat's archive and delete; these tests act as the owner themselves.
vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonating: () => false };
});

// The list's grouping has tests of its own: here only its answer matters.
vi.mock("@/features/chat/thread-list/components/waiting-chats-read", async () => {
    const { useEffect } = await import("react");

    const WaitingChatsRead = ({ onRead }: { onRead: (ids: string[]) => void }) => {
        useEffect(() => {
            onRead(harness.waiting);
        }, [onRead]);

        return null;
    };

    return { default: WaitingChatsRead };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const searchMessages = {
        queryOptions: (args: unknown) => {
            harness.searchArgs.push(args);

            return {
                queryFn: async () => {
                    const query = (args as { searchQuery: string }).searchQuery;

                    if (query.startsWith("gamma")) {
                        const busy = Array.from({ length: 9 }, (_, index) => {
                            return { _id: `busy-${index}`, order: index, stepOrder: 0, text: `gamma busy match ${index}` };
                        });

                        return {
                            continueCursor: "",
                            isDone: true,
                            page: [
                                { _id: "thread-busy", relevantMessages: busy, title: "Busy thread" },
                                {
                                    _id: "thread-quiet",
                                    relevantMessages: [{ _id: "quiet-0", order: 1, stepOrder: 0, text: "gamma quiet match" }],
                                    title: "Quiet thread",
                                },
                            ],
                        };
                    }

                    if (query.startsWith("delta") || query.startsWith("epsilon")) {
                        // A prompt that holds lines of a file, or of a diff, found by a word inside those lines.
                        const quoted = query.startsWith("delta")
                            ? "> `src/lib/a.ts`, lines 12-13, as viewed at 14:32:\n> const delta = 1;\n> const rows = 2;\n\nwhy two rows?"
                            : "From the diff of your changes, src/a.ts, lines 1:\n```diff\n+const epsilon = 1;\n```\n\nwhy one?";

                        return {
                            continueCursor: "",
                            isDone: true,
                            page: [
                                { _id: "thread-3", relevantMessages: [{ _id: "message-11", order: 3, stepOrder: 0, text: quoted }], title: "Billing worker" },
                            ],
                        };
                    }

                    const [id, text] = query.startsWith("beta")
                        ? ["message-7", "The beta cohort starts in May"]
                        : ["message-9", "We agreed on the alpha rollout date"];

                    return {
                        continueCursor: "",
                        isDone: true,
                        page: [{ _id: "thread-2", relevantMessages: [{ _id: id, order: 3, stepOrder: 0, text }], title: "Launch notes" }],
                    };
                },
                queryKey: ["searchMessages", args],
            };
        },
    };
    const pinned = {
        queryOptions: () => {
            return { queryFn: async () => [], queryKey: ["pinned"] };
        },
    };
    const findThreadsByReference = {
        queryOptions: (args: unknown) => {
            harness.linkedArgs.push(args);

            return { queryFn: async () => harness.linked, queryKey: ["linked", args] };
        },
    };

    return {
        useAction: () => async (args: unknown) => {
            harness.meaningArgs.push(args);

            if (harness.meaningFails) {
                throw new Error("Rate limited");
            }

            if (harness.meaningRefused) {
                throw Object.assign(new Error("Search by meaning is not available under your model rules"), {
                    code: "FORBIDDEN",
                    data: { code: "MEANING_SEARCH_REFUSED" },
                });
            }

            return harness.meaning;
        },
        useCRPC: () => {
            return {
                chat: {
                    composite: {
                        getResumableThreadIds: {
                            queryOptions: () => {
                                return { queryFn: skipToken, queryKey: ["resumable"] };
                            },
                        },
                    },
                    functions: { getPinnedThreads: pinned, searchMessages },
                },
                source_control: { pr_threads: { findThreadsByReference } },
            };
        },
        useLunoraAuth: () => {
            return { isAuthenticated: true, isLoading: false };
        },
    };
});

vi.mock("@/features/projects/hooks/use-projects", () => {
    return {
        useProjectList: () => {
            return { hasMore: harness.projectsHasMore, isAnswered: !harness.projectsFail, isError: harness.projectsFail, projects: harness.projects };
        },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: harness.userId } } };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        useNavigate: () => vi.fn(),
        useRouter: () => {
            return { navigate: harness.navigate };
        },
    };
});

vi.mock("@/features/chat/thread/message-list", () => {
    return { scrollToMessage: harness.scrollToMessage };
});

vi.mock("@/features/chat/core/hooks/use-all-threads-data", () => {
    return {
        default: () => {
            return { hasMore: harness.hasMore, lunora: harness.threads };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-current-model", () => {
    return { default: () => "model" };
});

vi.mock("@/features/chat/copy-chat/use-copy-chat-link", () => {
    return { default: () => harness.copyChatLink };
});

vi.mock("@/features/chat/copy-chat/use-copy-chat-markdown", () => {
    return {
        default: () => {
            return { copyMarkdown: harness.copyMarkdown, isCopying: false };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-thread-manager", () => {
    return {
        useThreadManager: () => {
            return { deleteBranch: harness.deleteBranch, switchToBranch: harness.switchToBranch };
        },
    };
});

vi.mock("@/features/chat/core/stores/thread-store-hooks", () => {
    return { useCurrentThreadId: () => harness.currentThreadId, useThreadMetadata: () => new Map() };
});

vi.mock("@/features/chat/thread-list/hooks/use-thread-handlers", () => {
    return {
        default: () => {
            return {
                confirmBeforeDelete: harness.confirmBeforeDelete,
                confirmDialog: null,
                handleCreateBranch: vi.fn(),
                handlePinThread: vi.fn(),
                handleUnpinThread: harness.handleUnpinThread,
                updateThread: harness.updateThread,
            };
        },
    };
});

vi.mock("@/features/layout/hooks/use-ui-state", () => {
    return {
        useKeyboardShortcuts: () => {
            return { keyboardShortcuts: { commandPalette: "ctrl+k" } };
        },
    };
});

const RESULT_TEXT = /alpha rollout date/;
const LOADED_ONLY = /chats loaded here are filtered;/;
const BETA_TEXT = /beta cohort starts/;
const FIRST_PROJECTS_ONLY = /Only the first 1 projects are listed here/;
const LOCKED_MAY_BE_MISSING = /Locked chats do not reveal their project/;
const MEANING_FAILED = /Search by meaning failed/;
const MEANING_REFUSED = /isn't available under your account's model rules/;
const PROJECTS_FAILED = /projects could not be loaded/;
const ARCHIVED_MEANING_NOTE = /closest matches across all your chats/;

/** True when `later` comes after `earlier` in document order. */
const isBefore = (earlier: Node, later: Node): boolean => earlier.compareDocumentPosition(later) === Node.DOCUMENT_POSITION_FOLLOWING;

const messageQueries = () => harness.searchArgs.filter((args) => args !== skipToken);

const renderPalette = (queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) => {
    const tree = () => createElement(QueryClientProvider, { client: queryClient }, createElement(GlobalCommandPalette));
    const view = render(tree());

    // A fresh element, so React re-renders the palette and reads the harness's current chat again.
    return { ...view, rerenderPalette: () => view.rerender(tree()) };
};

/** Steps the fake clock past the search debounce (the meaning-search tests run on fake timers). */
const waitPastDebounce = async () => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
    });
};

/** The scroll area under the list needs a constructible observer; the setup's mock is an arrow function. */
const stubResizeObserver = () => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
};

const openPalette = async () => {
    act(() => {
        useCommandDialogStore.getState().openCommandPalette();
    });

    return screen.findByRole("combobox");
};

describe("command palette message search", () => {
    beforeEach(() => {
        // The scroll area under the list needs a constructible observer and jsdom lacks getAnimations; the setup's mock is an arrow function
        // and is re-installed before every test.
        Element.prototype.getAnimations = () => [];
        stubResizeObserver();
        harness.searchArgs.length = 0;
        harness.navigate.mockClear();
        harness.scrollToMessage.mockClear();
    });

    afterEach(() => {
        act(() => {
            useCommandDialogStore.getState().close();
        });
    });

    it("does not query while the palette is closed", () => {
        renderPalette();

        expect(messageQueries()).toHaveLength(0);
    });

    it("skips the query under two characters", async () => {
        const user = exactClockUser();

        renderPalette();
        const input = await openPalette();

        await user.type(input, "a");
        await new Promise<void>((resolve) => {
            setTimeout(resolve, 400);
        });

        expect(messageQueries()).toHaveLength(0);
        expect(screen.queryByText("Messages")).toBeNull();
    });

    it("waits for the debounce, then lists message hits below the thread titles", async () => {
        const user = exactClockUser();

        renderPalette();
        const input = await openPalette();

        await user.type(input, "alpha");

        // Typing has not paused yet.
        expect(messageQueries()).toHaveLength(0);

        const hit = await screen.findByText(RESULT_TEXT, undefined, { timeout: 3000 });

        // queryOptions is rebuilt on every render; what matters is the one query it describes.
        expect(new Set(messageQueries().map((args) => (args as { searchQuery: string }).searchQuery))).toEqual(new Set(["alpha"]));
        expect(messageQueries()[0]).toMatchObject({ paginationOpts: { cursor: null } });

        const title = screen.getByText("Alpha plan");
        const messagesLabel = screen.getByText("Messages");

        // Thread titles come first in document order.
        expect(isBefore(title, messagesLabel)).toBe(true);
        expect(isBefore(title, hit)).toBe(true);
        expect(screen.getByText("Launch notes")).toBeTruthy();
    });

    it("keeps the hit of a prompt that quotes lines of a file out of analytics capture, and leaves an ordinary hit as it was", async () => {
        const user = exactClockUser();

        renderPalette();

        const input = await openPalette();

        await user.type(input, "alpha");

        const ordinary = await screen.findByRole("option", { name: (name) => RESULT_TEXT.test(name) }, { timeout: 3000 });

        expect(ordinary.className).not.toContain("ph-no-capture");

        await user.clear(input);
        await user.type(input, "delta");

        const quoted = await screen.findByRole("option", { name: (name) => name.includes("const delta = 1;") }, { timeout: 3000 });

        expect(quoted.className).toContain("ph-no-capture");

        await user.clear(input);
        await user.type(input, "epsilon");

        const asked = await screen.findByRole("option", { name: (name) => name.includes("const epsilon = 1;") }, { timeout: 3000 });

        expect(asked.className).toContain("ph-no-capture");
    });

    it("opens the hit's thread at the message", async () => {
        const user = exactClockUser();

        renderPalette();
        const input = await openPalette();

        await user.type(input, "alpha");
        await user.click(await screen.findByText(RESULT_TEXT, undefined, { timeout: 3000 }));

        await waitFor(() => expect(harness.navigate).toHaveBeenCalledTimes(1));
        expect(harness.navigate).toHaveBeenCalledWith({ hash: "message-message-9", params: { threadId: "thread-2" }, search: {}, to: "/chat/$threadId" });
        expect(harness.scrollToMessage).toHaveBeenCalledWith("message-9", { position: { order: 3, stepOrder: 0 }, threadId: "thread-2" });
    });

    it("shows no message hits while the debounce is pending", async () => {
        const user = exactClockUser();

        renderPalette();
        const input = await openPalette();

        await user.type(input, "alpha");
        await screen.findByText(RESULT_TEXT, undefined, { timeout: 3000 });

        await user.clear(input);
        await user.type(input, "alphab");

        // The input has moved on; the earlier query's hits must not stay selectable.
        expect(screen.queryByText(RESULT_TEXT)).toBeNull();
        expect(screen.queryByText("Messages")).toBeNull();
    });

    it("replaces the previous query's hits with the current query's", async () => {
        const user = exactClockUser();

        renderPalette();
        const input = await openPalette();

        await user.type(input, "alpha");
        await screen.findByText(RESULT_TEXT, undefined, { timeout: 3000 });

        await user.clear(input);
        await user.type(input, "beta");

        expect(screen.queryByText(RESULT_TEXT)).toBeNull();
        expect(await screen.findByText(BETA_TEXT, undefined, { timeout: 3000 })).toBeTruthy();
        expect(screen.queryByText(RESULT_TEXT)).toBeNull();
    });

    it("keeps a busy thread from filling every slot", async () => {
        const user = exactClockUser();

        renderPalette();
        const input = await openPalette();

        await user.type(input, "gamma");

        expect(await screen.findByText("gamma quiet match", undefined, { timeout: 3000 })).toBeTruthy();
        expect(screen.getByText("gamma busy match 0")).toBeTruthy();
        // Eight slots: the quiet thread's hit takes one, so the busy thread's seventh match is cut.
        expect(screen.getByText("gamma busy match 6")).toBeTruthy();
        expect(screen.queryByText("gamma busy match 7")).toBeNull();
    });

    it("opens a highlighted message hit with Enter", async () => {
        const user = exactClockUser();

        renderPalette();
        const input = await openPalette();

        await user.type(input, "alpha");
        await screen.findByText(RESULT_TEXT, undefined, { timeout: 3000 });

        act(() => {
            input.focus();
        });
        await user.keyboard("{ArrowDown}");
        expect(screen.getByRole("option", { name: RESULT_TEXT }).dataset.highlighted).toBeDefined();
        act(() => {
            input.focus();
        });
        await user.keyboard("{Enter}");

        await waitFor(() => expect(harness.navigate).toHaveBeenCalledTimes(1));
        expect(harness.navigate).toHaveBeenCalledWith({ hash: "message-message-9", params: { threadId: "thread-2" }, search: {}, to: "/chat/$threadId" });
        expect(harness.scrollToMessage).toHaveBeenCalledWith("message-9", { position: { order: 3, stepOrder: 0 }, threadId: "thread-2" });
    });
});

describe("command palette thread delete confirmation", () => {
    beforeEach(() => {
        Element.prototype.getAnimations = () => [];
        stubResizeObserver();
        harness.confirmBeforeDelete = true;
        harness.deleteBranch = vi.fn(async () => {
            return { deletedIds: [], threadDeleted: true };
        });
    });

    afterEach(() => {
        act(() => {
            useCommandDialogStore.getState().close();
        });
        harness.deleteBranch = undefined;
        harness.currentThreadId = undefined;
    });

    it("asks before deleting a thread from its row, and deletes it only once confirmed", async () => {
        const user = exactClockUser();

        renderPalette();
        await openPalette();

        await user.click(await screen.findByRole("button", { name: "Delete chat" }));

        expect(harness.deleteBranch).not.toHaveBeenCalled();
        // The same destructive dialog the sidebar row opens; nothing deletes until its delete button is pressed.
        expect(await screen.findByText("Delete chat?")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Delete" }));

        expect(harness.deleteBranch).toHaveBeenCalledWith("thread-1");
    });

    it("deletes a thread from its row at once, with no confirmation, when the setting is saved as off", async () => {
        const user = exactClockUser();

        harness.confirmBeforeDelete = false;
        renderPalette();
        await openPalette();

        await user.click(await screen.findByRole("button", { name: "Delete chat" }));

        expect(harness.deleteBranch).toHaveBeenCalledWith("thread-1");
    });

    it("asks before deleting the open thread from the palette's thread actions, and deletes it only once confirmed", async () => {
        const user = exactClockUser();

        harness.currentThreadId = "thread-1";
        renderPalette();
        await openPalette();

        await user.click(await screen.findByRole("option", { name: "Delete chat" }));

        expect(harness.deleteBranch).not.toHaveBeenCalled();
        expect(await screen.findByText("Delete chat?")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Delete" }));

        expect(harness.deleteBranch).toHaveBeenCalledWith("thread-1");
    });

    it("deletes the open thread from the palette's thread actions at once when the setting is saved as off", async () => {
        const user = exactClockUser();

        harness.confirmBeforeDelete = false;
        harness.currentThreadId = "thread-1";
        renderPalette();
        await openPalette();

        await user.click(await screen.findByRole("option", { name: "Delete chat" }));

        expect(harness.deleteBranch).toHaveBeenCalledWith("thread-1");
    });

    it("copies the open thread's link and its text from the thread actions, and closes", async () => {
        harness.currentThreadId = "thread-1";
        renderPalette();

        await openPalette();
        await userEvent.click(await screen.findByRole("option", { name: "Copy chat link" }));

        expect(harness.copyChatLink).toHaveBeenCalledWith("thread-1");
        expect(useCommandDialogStore.getState().isOpen).toBe(false);

        await openPalette();
        await userEvent.click(await screen.findByRole("option", { name: "Copy as Markdown" }));

        expect(harness.copyMarkdown).toHaveBeenCalledWith("thread-1");
        expect(useCommandDialogStore.getState().isOpen).toBe(false);
    });

    it("returns to the palette when the delete prompt is cancelled, so keyboard focus is not lost", async () => {
        const user = exactClockUser();

        renderPalette();
        await openPalette();

        await user.click(await screen.findByRole("button", { name: "Delete chat" }));
        expect(await screen.findByText("Delete chat?")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Cancel" }));

        await waitFor(() => expect(useCommandDialogStore.getState().isOpen).toBe(true));
        expect(await screen.findByRole("combobox")).toBeTruthy();
        expect(harness.deleteBranch).not.toHaveBeenCalled();
    });

    it("returns to the palette after a cancel that follows a confirmed delete", async () => {
        const user = exactClockUser();

        renderPalette();
        await openPalette();

        await user.click(await screen.findByRole("button", { name: "Delete chat" }));
        await user.click(await screen.findByRole("button", { name: "Delete" }));

        await waitFor(() => expect(harness.deleteBranch).toHaveBeenCalledTimes(1));
        expect(useCommandDialogStore.getState().isOpen).toBe(false);

        await openPalette();
        await user.click(await screen.findByRole("button", { name: "Delete chat" }));
        expect(await screen.findByText("Delete chat?")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Cancel" }));

        expect(await screen.findByRole("combobox")).toBeTruthy();
    });

    it("reopens the palette when its archive confirmation is backed out of, instead of leaving it closed", async () => {
        const user = exactClockUser();

        harness.updateThread.mockClear();
        renderPalette();
        await openPalette();

        await user.click(await screen.findByRole("button", { name: "Archive chat" }));

        expect(harness.updateThread.mock.calls[0]?.[0]).toBe("thread-1");
        expect(useCommandDialogStore.getState().isOpen).toBe(false);

        const options = harness.updateThread.mock.calls[0]?.[3] as { onCancel: () => void };

        act(() => {
            options.onCancel();
        });

        expect(useCommandDialogStore.getState().isOpen).toBe(true);
    });

    it("brings the palette back with its search text when its archive confirmation is backed out of", async () => {
        const user = exactClockUser();

        harness.updateThread.mockClear();
        renderPalette();
        const input = await openPalette();

        await user.type(input, "alpha");
        await user.click(await screen.findByRole("button", { name: "Archive chat" }));

        expect(useCommandDialogStore.getState().isOpen).toBe(false);

        const options = harness.updateThread.mock.calls[0]?.[3] as { onCancel: () => void };

        act(() => {
            options.onCancel();
        });

        expect(useCommandDialogStore.getState().isOpen).toBe(true);
        expect((screen.getByRole("combobox") as HTMLInputElement).value).toBe("alpha");
    });

    it("drops a pending delete of the open chat once another chat is open, so a confirm cannot delete the chat it left", async () => {
        const user = exactClockUser();

        harness.currentThreadId = "thread-1";
        const view = renderPalette();

        await openPalette();

        await user.click(await screen.findByRole("option", { name: "Delete chat" }));
        expect(await screen.findByText("Delete chat?")).toBeTruthy();

        harness.currentThreadId = "thread-2";
        view.rerenderPalette();

        await waitFor(() => expect(screen.queryByText("Delete chat?")).toBeNull());
        expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
        expect(harness.deleteBranch).not.toHaveBeenCalled();
    });
});

describe("command palette state tags", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const NOW = 1_800_000_000_000;

    beforeEach(() => {
        Element.prototype.getAnimations = () => [];
        stubResizeObserver();
    });

    afterEach(() => {
        act(() => {
            useCommandDialogStore.getState().close();
        });
        harness.threads = [{ _id: "thread-1", status: "active", title: "Alpha plan" }];
        harness.hasMore = false;
        vi.useRealTimers();
    });

    it("drops a thread from #snoozed once a snooze longer than one timer allows has ended, with the palette left open", async () => {
        const user = exactClockUser();

        vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
        // Thirty days: past the longest delay one timer takes, so the palette needs a second timer to see the snooze end.
        harness.threads = [{ _id: "thread-s", snoozedUntil: NOW + 30 * DAY_MS, status: "active", title: "Later plan" }];
        renderPalette();

        act(() => {
            useCommandDialogStore.getState().openCommandPalette();
        });

        await user.type(screen.getByRole("combobox"), "#snoozed");

        expect(screen.getByText("Later plan")).toBeTruthy();

        act(() => {
            vi.advanceTimersByTime(25 * DAY_MS);
        });
        act(() => {
            vi.advanceTimersByTime(6 * DAY_MS);
        });

        expect(screen.queryByText("Later plan")).toBeNull();
    });

    it("says a state tag covered only the loaded threads when the list has more, and says nothing when it has all", async () => {
        const user = exactClockUser();

        harness.threads = [{ _id: "thread-w", status: "running", title: "Busy plan" }];
        harness.hasMore = true;
        const { unmount } = renderPalette();
        const input = await openPalette();

        await user.type(input, "#working");

        expect(screen.getByText("Busy plan")).toBeTruthy();
        expect(screen.getByText(LOADED_ONLY)).toBeTruthy();

        // Without a tag, nothing is filtered by state, so there is nothing to qualify.
        await user.clear(input);
        await user.type(input, "Busy");
        expect(screen.queryByText(LOADED_ONLY)).toBeNull();

        unmount();
        act(() => {
            useCommandDialogStore.getState().close();
        });
        harness.hasMore = false;
        renderPalette();
        await user.type(await openPalette(), "#working");

        expect(screen.queryByText(LOADED_ONLY)).toBeNull();
    });
});

describe("command palette filters and meaning search", () => {
    beforeEach(() => {
        // The debounce is stepped by hand; the clock also follows real time so Testing Library's polling still runs.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        Element.prototype.getAnimations = () => [];
        stubResizeObserver();
        harness.meaningArgs.length = 0;
        harness.searchArgs.length = 0;
    });

    afterEach(() => {
        act(() => {
            useCommandDialogStore.getState().close();
        });
        harness.threads = [{ _id: "thread-1", status: "active", title: "Alpha plan" }];
        harness.meaning = [];
        harness.meaningFails = false;
        harness.meaningRefused = false;
        harness.projects = [];
        harness.projectsHasMore = false;
        harness.projectsFail = false;
        harness.hasMore = false;
        harness.searchArgs.length = 0;
        vi.useRealTimers();
    });

    it("runs no message search under a filter, whose rows it could not show", async () => {
        const user = exactClockUser();

        renderPalette();
        const input = await openPalette();

        await user.click(screen.getByRole("button", { name: "Chats" }));
        await user.type(input, "alpha");
        await waitPastDebounce();

        expect(messageQueries()).toHaveLength(0);
    });

    it("does not send a meaning query longer than the server accepts", async () => {
        renderPalette();
        const input = await openPalette();

        fireEvent.change(input, { target: { value: "a".repeat(2001) } });
        await waitPastDebounce();

        expect(harness.meaningArgs).toHaveLength(0);
    });

    it("says an archived list covers only the loaded threads, and a project list only the first page", async () => {
        const user = exactClockUser();

        harness.hasMore = true;
        harness.projectsHasMore = true;
        harness.projects = [{ _id: "p-billing", title: "Billing" }];
        renderPalette();
        await openPalette();

        expect(screen.queryByText(LOADED_ONLY)).toBeNull();

        await user.click(screen.getByRole("button", { name: "Archived" }));
        expect(screen.getByText(LOADED_ONLY)).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Projects" }));
        expect(screen.getByText(FIRST_PROJECTS_ONLY)).toBeTruthy();
    });

    it("says a failed project list failed instead of finding no projects", async () => {
        const user = exactClockUser();

        harness.threads = [];
        harness.projectsFail = true;
        renderPalette();
        await openPalette();

        await user.click(screen.getByRole("button", { name: "Projects" }));

        expect(screen.getByRole("alert").textContent).toMatch(PROJECTS_FAILED);
        expect(screen.queryByText("No results found.")).toBeNull();
    });

    it("picking a project found by its name clears the text, so the project's threads show", async () => {
        const user = exactClockUser();

        harness.threads = [{ _id: "thread-1a", projectId: "p-billing", status: "active", title: "Refund flow" }];
        harness.projects = [{ _id: "p-billing", title: "Billing" }];
        renderPalette();
        const input = await openPalette();

        await user.click(screen.getByRole("button", { name: "Projects" }));
        await user.type(input, "Bill");
        await user.click(screen.getByText("Billing"));

        expect((input as HTMLInputElement).value).toBe("");
        expect(screen.getByText("Refund flow")).toBeTruthy();
    });

    it("turning on the projects filter clears a chosen project, so the list is not left empty", async () => {
        const user = exactClockUser();

        harness.threads = [{ _id: "thread-1a", projectId: "p-billing", status: "active", title: "Refund flow" }];
        harness.projects = [{ _id: "p-billing", title: "Billing" }];
        renderPalette();
        await openPalette();

        await user.click(screen.getByRole("button", { name: "Projects" }));
        await user.click(screen.getByText("Billing"));
        await user.click(screen.getByRole("button", { name: "Projects" }));

        expect(screen.queryByRole("button", { name: "Project: Billing" })).toBeNull();
        expect(screen.getByText("Billing")).toBeTruthy();
    });

    it("finds 'PDF totals off by one' for 'the invoice bug' through the meaning search", async () => {
        const user = exactClockUser();

        harness.threads = [];
        harness.meaning = [{ archived: false, score: 0.82, threadId: "thread-pdf", title: "PDF totals off by one" }];
        renderPalette();
        const input = await openPalette();

        await user.type(input, "the invoice bug");

        expect(await screen.findByText("PDF totals off by one", undefined, { timeout: 3000 })).toBeTruthy();
        expect(screen.getByText("Related chats")).toBeTruthy();
        expect(harness.meaningArgs).toContainEqual({ archivedOnly: false, query: "the invoice bug" });
    });

    it("says a refused meaning search failed instead of finding nothing", async () => {
        const user = exactClockUser();

        harness.threads = [];
        harness.meaningFails = true;
        renderPalette();
        const input = await openPalette();

        await user.type(input, "the invoice bug");

        const alert = await screen.findByRole("alert", undefined, { timeout: 3000 });

        expect(alert.textContent).toMatch(MEANING_FAILED);
        expect(screen.queryByText("No results found.")).toBeNull();
    });

    it("says the account's model rules refuse the meaning search instead of finding nothing or a passing failure", async () => {
        const user = exactClockUser();

        harness.threads = [];
        harness.meaningRefused = true;
        renderPalette();
        const input = await openPalette();

        await user.type(input, "the invoice bug");

        const alert = await screen.findByRole("alert", undefined, { timeout: 3000 });

        expect(alert.textContent).toMatch(MEANING_REFUSED);
        expect(alert.textContent).not.toMatch(MEANING_FAILED);
        expect(screen.queryByText("No results found.")).toBeNull();
        expect(harness.meaningArgs).toHaveLength(1);
    });

    it("keeps the meaning hits when a message is sent to a thread while the palette is open", async () => {
        const user = exactClockUser();

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

        harness.meaning = [{ archived: false, score: 0.82, threadId: "thread-pdf", title: "PDF totals off by one" }];
        renderPalette(queryClient);
        await user.type(await openPalette(), "the invoice bug");
        await waitPastDebounce();
        expect(harness.meaningArgs).toHaveLength(1);

        await act(async () => {
            await new MutationObserver(queryClient, {
                mutationFn: async (_variables: { threadId: string }) => undefined,
                mutationKey: ["lunora", "chat_guest_links:sendHeldGuestMessage"],
            }).mutate({ threadId: "thread-pdf" });
        });
        await waitPastDebounce();

        expect(harness.meaningArgs).toHaveLength(1);
    });

    it("asks the meaning search again once a listed thread is renamed while the palette is open", async () => {
        const user = exactClockUser();

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

        harness.meaning = [{ archived: false, score: 0.82, threadId: "thread-pdf", title: "PDF totals off by one" }];
        renderPalette(queryClient);
        await user.type(await openPalette(), "the invoice bug");
        await waitPastDebounce();
        expect(harness.meaningArgs).toHaveLength(1);

        await act(async () => {
            await new MutationObserver(queryClient, {
                mutationFn: async (_variables: { threadId: string; title: string }) => "",
                mutationKey: ["lunora", "chat_functions:updateThread"],
            }).mutate({ threadId: "thread-pdf", title: "Renamed" });
        });

        await waitFor(() => {
            expect(harness.meaningArgs).toHaveLength(2);
        });
    });

    it("asks the archived-only meaning search again once an active thread is archived, which its hits could not list", async () => {
        const user = exactClockUser();

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

        harness.meaning = [{ archived: true, score: 0.82, threadId: "thread-pdf", title: "PDF totals off by one" }];
        renderPalette(queryClient);
        const input = await openPalette();

        await user.click(screen.getByRole("button", { name: "Archived" }));
        await user.type(input, "the invoice bug");
        await waitPastDebounce();
        expect(harness.meaningArgs).toStrictEqual([{ archivedOnly: true, query: "the invoice bug" }]);

        await act(async () => {
            await new MutationObserver(queryClient, {
                mutationFn: async (_variables: { model: string; status: string; threadId: string }) => "",
                mutationKey: ["lunora", "chat_functions:updateThread"],
            }).mutate({ model: "gpt-4o", status: "archived", threadId: "thread-active" });
        });

        await waitFor(() => {
            expect(harness.meaningArgs).toHaveLength(2);
        });
        expect(harness.meaningArgs[1]).toStrictEqual({ archivedOnly: true, query: "the invoice bug" });
    });

    it("keeps an unfiltered meaning search's hits when a thread it does not list is archived", async () => {
        const user = exactClockUser();

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

        harness.meaning = [{ archived: false, score: 0.82, threadId: "thread-pdf", title: "PDF totals off by one" }];
        renderPalette(queryClient);
        await user.type(await openPalette(), "the invoice bug");
        await waitPastDebounce();
        expect(harness.meaningArgs).toHaveLength(1);

        await act(async () => {
            await new MutationObserver(queryClient, {
                mutationFn: async (_variables: { model: string; status: string; threadId: string }) => "",
                mutationKey: ["lunora", "chat_functions:updateThread"],
            }).mutate({ model: "gpt-4o", status: "archived", threadId: "thread-other" });
        });
        await waitPastDebounce();

        expect(harness.meaningArgs).toHaveLength(1);
    });

    it("lists meaning hits after the exact title matches, and does not repeat a thread the title already matched", async () => {
        const user = exactClockUser();

        harness.threads = [{ _id: "thread-x", status: "active", title: "Invoice export" }];
        harness.meaning = [
            { archived: false, score: 0.9, threadId: "thread-x", title: "Invoice export" },
            { archived: false, score: 0.7, threadId: "thread-y", title: "PDF totals off by one" },
        ];
        renderPalette();
        const input = await openPalette();

        await user.type(input, "invoice");

        const meaningHit = await screen.findByText("PDF totals off by one", undefined, { timeout: 3000 });

        expect(screen.getAllByText("Invoice export")).toHaveLength(1);
        expect(isBefore(screen.getByText("Invoice export"), meaningHit)).toBe(true);
    });

    it("picking a project keeps the Archived filter on, so the project's archived threads show", async () => {
        const user = exactClockUser();

        harness.threads = [
            { _id: "thread-1a", projectId: "p-billing", status: "active", title: "Refund flow" },
            { _id: "thread-1b", projectId: "p-billing", status: "archived", title: "Old refund run" },
        ];
        harness.projects = [{ _id: "p-billing", title: "Billing" }];
        renderPalette();
        await openPalette();

        await user.click(screen.getByRole("button", { name: "Archived" }));
        await user.click(screen.getByRole("button", { name: "Projects" }));
        await user.click(screen.getByText("Billing"));

        expect(screen.getByText("Old refund run")).toBeTruthy();
        expect(screen.queryByText("Refund flow")).toBeNull();
        expect(screen.getByRole("button", { name: "Archived" }).getAttribute("aria-pressed")).toBe("true");
        expect(screen.getByRole("button", { name: "Projects" }).getAttribute("aria-pressed")).toBe("false");
    });

    it("asks the meaning search for archived threads only under the Archived filter", async () => {
        const user = exactClockUser();

        renderPalette();
        const input = await openPalette();

        await user.click(screen.getByRole("button", { name: "Archived" }));
        await user.type(input, "the invoice bug");
        await waitPastDebounce();

        expect(harness.meaningArgs).toContainEqual({ archivedOnly: true, query: "the invoice bug" });
    });

    it("says archived meaning hits come from the closest matches overall, and only under the Archived filter", async () => {
        const user = exactClockUser();

        harness.threads = [];
        harness.meaning = [{ archived: true, score: 0.82, threadId: "thread-pdf", title: "PDF totals off by one" }];
        renderPalette();
        const input = await openPalette();

        await user.type(input, "the invoice bug");
        await waitPastDebounce();

        expect(screen.queryByText(ARCHIVED_MEANING_NOTE)).toBeNull();

        await user.click(screen.getByRole("button", { name: "Archived" }));

        expect(await screen.findByText(ARCHIVED_MEANING_NOTE, undefined, { timeout: 3000 })).toBeTruthy();
    });

    it("does not embed a query again when the text is edited back to it, and drops the hits when the palette closes", async () => {
        const user = exactClockUser();

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

        renderPalette(queryClient);
        const input = await openPalette();

        await user.type(input, "the invoice bug");
        await waitPastDebounce();
        await user.clear(input);
        await user.type(input, "the invoice bugs");
        await waitPastDebounce();
        await user.clear(input);
        await user.type(input, "the invoice bug");
        await waitPastDebounce();

        expect(harness.meaningArgs).toEqual([
            { archivedOnly: false, query: "the invoice bug" },
            { archivedOnly: false, query: "the invoice bugs" },
        ]);

        act(() => {
            useCommandDialogStore.getState().close();
        });

        await waitFor(() => {
            const kept = queryClient
                .getQueryCache()
                .findAll({ queryKey: ["command-palette", "meaning"] })
                .filter((query) => query.state.data !== undefined);

            expect(kept).toHaveLength(0);
        });
    });

    it("the projects filter lists project rows only, and choosing one narrows the threads to that project", async () => {
        const user = exactClockUser();

        harness.threads = [
            { _id: "thread-1a", projectId: "p-billing", status: "active", title: "Refund flow" },
            { _id: "thread-2a", projectId: "p-other", status: "active", title: "Other chat" },
        ];
        harness.projects = [{ _id: "p-billing", title: "Billing" }];
        renderPalette();
        await openPalette();

        await user.click(screen.getByRole("button", { name: "Projects" }));

        expect(screen.getByText("Billing")).toBeTruthy();
        expect(screen.queryByText("Refund flow")).toBeNull();
        expect(screen.queryByText("Go to chat")).toBeNull();

        await user.click(screen.getByText("Billing"));

        expect(screen.getByText("Refund flow")).toBeTruthy();
        expect(screen.queryByText("Other chat")).toBeNull();
        expect(screen.getByRole("button", { name: "Project: Billing" })).toBeTruthy();
    });

    it("says locked chats may be missing under a chosen project, whose stubs carry no project", async () => {
        const user = exactClockUser();

        harness.threads = [
            { _id: "thread-1a", projectId: "p-billing", status: "active", title: "Refund flow" },
            { _id: "thread-locked", lockedAt: 1, status: "active" },
        ];
        harness.projects = [{ _id: "p-billing", title: "Billing" }];
        renderPalette();
        await openPalette();

        expect(screen.queryByText(LOCKED_MAY_BE_MISSING)).toBeNull();

        await user.click(screen.getByRole("button", { name: "Projects" }));
        await user.click(screen.getByText("Billing"));

        expect(screen.getByText("Refund flow")).toBeTruthy();
        expect(screen.getByText(LOCKED_MAY_BE_MISSING)).toBeTruthy();
    });

    it("says nothing about locked chats under a project when none are loaded", async () => {
        const user = exactClockUser();

        harness.threads = [{ _id: "thread-1a", projectId: "p-billing", status: "active", title: "Refund flow" }];
        harness.projects = [{ _id: "p-billing", title: "Billing" }];
        renderPalette();
        await openPalette();

        await user.click(screen.getByRole("button", { name: "Projects" }));
        await user.click(screen.getByText("Billing"));

        expect(screen.getByText("Refund flow")).toBeTruthy();
        expect(screen.queryByText(LOCKED_MAY_BE_MISSING)).toBeNull();
    });
});

describe("command palette pull request references", () => {
    beforeEach(() => {
        Element.prototype.getAnimations = () => [];
        stubResizeObserver();
        harness.linked = [];
        harness.linkedArgs.length = 0;
        harness.switchToBranch.mockClear();
    });

    afterEach(() => {
        act(() => {
            useCommandDialogStore.getState().close();
        });
    });

    const lookups = () => harness.linkedArgs.filter((args) => args !== skipToken);

    it("lists the thread linked to the pull request first, and says it is a pull request", async () => {
        const user = exactClockUser();

        harness.linked = [{ archived: false, number: 4127, repository: "octo/hello", threadId: "thread-linked", title: "Parser rewrite" }];
        renderPalette();
        const input = await openPalette();

        await user.type(input, "#4127");

        const row = await screen.findByText("Parser rewrite", undefined, { timeout: 3000 });

        expect(new Set(lookups().map((args) => (args as { query: string }).query))).toEqual(new Set(["#4127"]));
        expect(screen.getByText("PR octo/hello#4127")).toBeTruthy();
        // Above the other groups, the message hits for the same text included.
        expect(isBefore(row, await screen.findByText(RESULT_TEXT, undefined, { timeout: 3000 }))).toBe(true);

        await user.click(row);

        expect(harness.switchToBranch).toHaveBeenCalledWith("thread-linked");
    });

    it("lists a linked thread whose title also matches only once, in the linked group", async () => {
        const user = exactClockUser();

        const { threads } = harness;

        harness.threads = [{ _id: "thread-linked", status: "active", title: "Fix 4127" }];
        harness.linked = [{ archived: false, number: 4127, repository: "octo/hello", threadId: "thread-linked", title: "Fix 4127" }];
        renderPalette();
        const input = await openPalette();

        await user.type(input, "4127");

        await screen.findByText("PR octo/hello#4127", undefined, { timeout: 3000 });

        expect(screen.getAllByText("Fix 4127")).toHaveLength(1);
        harness.threads = threads;
    });

    it("says which issue an issue match is linked to", async () => {
        const user = exactClockUser();

        harness.linked = [{ archived: false, issue: "ENG-12", threadId: "thread-linked", title: "Parser rewrite" }];
        renderPalette();
        const input = await openPalette();

        await user.type(input, "ENG-12");

        await screen.findByText("Issue ENG-12", undefined, { timeout: 3000 });

        expect(screen.getByText("Linked to the issue")).toBeTruthy();
    });

    it("does not look up a query without a digit", async () => {
        const user = exactClockUser();

        renderPalette();
        const input = await openPalette();

        await user.type(input, "alpha");
        await screen.findByText(RESULT_TEXT, undefined, { timeout: 3000 });

        expect(lookups()).toHaveLength(0);
    });
});

const NEXT_WAITING = /Go to the next chat that needs you/;

describe("command palette: the next chat that needs you", () => {
    beforeEach(() => {
        Element.prototype.getAnimations = () => [];
        stubResizeObserver();
        harness.waiting = [];
        useCommandDialogStore.getState().close();
    });

    it("lists the entry only while a chat waits", async () => {
        harness.waiting = ["0193c1b2-7d1e-7a3c-9f00-000000000001"];
        renderPalette();
        await openPalette();

        expect(await screen.findByRole("option", { name: NEXT_WAITING })).toBeTruthy();
    });

    it("leaves the entry out when none waits", async () => {
        renderPalette();
        await openPalette();

        expect(await screen.findByRole("option", { name: "Go to chat" })).toBeTruthy();
        expect(screen.queryByRole("option", { name: NEXT_WAITING })).toBeNull();
    });
});

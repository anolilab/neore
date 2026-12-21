// @vitest-environment jsdom

/** The sidebar search: one server query per typing pause, and the last answer stays on screen until the next one arrives. */
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useThreadListUIStore } from "./stores/thread-list-ui-store";

/** What the list was given on each render: the query it searches for and the thread results it has. */
const listRenders = vi.hoisted(() => [] as { searchQuery: string; threadSearchResults: unknown }[]);

/** The thread searches the server was asked, each with the answer the test hands back. */
const searches = vi.hoisted(() => [] as { query: string; respond: (titles: string[]) => void }[]);

const composerAttach = vi.hoisted(() => vi.fn());

/** Which side of the sidebar is on: the Shared view filters its own rows and asks the server for nothing. */
const sharedView = vi.hoisted(() => {
    return { isShared: false };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings[0] };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        useLocation: () => {
            return { pathname: "/chat" };
        },
        // The list's file drop zone (`thread-list-drop-zone.tsx`) opens the new chat; no test here drops a file.
        useNavigate: () => () => Promise.resolve(),
        useRouter: () => {
            return { state: { location: { pathname: "/chat" } } };
        },
    };
});

// The list's file drop zone tags a drop with the account; no test here drops a file.
vi.mock("@/features/auth/hooks/use-auth-session", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("@/features/auth/hooks/use-auth-session")>()),
        useAuthSession: () => {
            return { data: null };
        },
    };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    const organization = { data: null };

    return {
        useAuth: () => {
            return { hooks: { useActiveOrganization: () => organization } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const pageOf = (titles: string[]) => {
        return {
            page: titles.map((title) => {
                return { _id: title, title };
            }),
        };
    };
    const ask = (query: string) =>
        new Promise((resolve) => {
            searches.push({ query, respond: (titles) => resolve(pageOf(titles)) });
        });
    const searchOptions = (name: string) => {
        return {
            queryOptions: (args: typeof skipToken | { searchQuery: string }) => {
                if (args === skipToken) {
                    return { queryFn: skipToken, queryKey: [name, "skip"] };
                }

                return {
                    queryFn: () => ask(args.searchQuery),
                    queryKey: [name, args],
                };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                chat: {
                    composite: {
                        getResumableThreadIds: {
                            queryOptions: () => {
                                return { queryFn: skipToken, queryKey: ["resumable"] };
                            },
                        },
                        getThreadListData: {
                            queryOptions: () => {
                                return { queryFn: skipToken, queryKey: ["threadList"] };
                            },
                        },
                    },
                    functions: { searchMessages: searchOptions("searchMessages"), searchThreads: searchOptions("searchThreads") },
                },
            };
        },
        useLunoraAuth: () => {
            return { isAuthenticated: true, isLoading: false };
        },
    };
});

vi.mock("@/features/chat/shared/use-shared-threads", () => {
    return { useSharedView: () => sharedView };
});

vi.mock("@/features/chat/shared/shared-thread-list", () => {
    return { default: () => <ul aria-label="Shared stand-in" /> };
});

// The drop zone hands dropped files to the new-chat composer: the test only needs to see that it does.
vi.mock("@/features/chat/core/utils/composer-submit", () => {
    return { discardComposerAttachNotFor: () => 0, requestComposerAttach: composerAttach, withdrawComposerAttach: vi.fn() };
});

vi.mock("./hooks/use-thread-list-cache", () => {
    return { useThreadListPlaceholder: () => undefined };
});

vi.mock("@/features/chat/tags/manage-thread-tags-dialog", () => {
    return { default: () => null };
});

vi.mock("./hierarchical-thread-list", () => {
    return {
        default: (props: { searchQuery: string; threadSearchResults: unknown }) => {
            listRenders.push({ searchQuery: props.searchQuery, threadSearchResults: props.threadSearchResults });

            return null;
        },
    };
});

const { default: ThreadList } = await import("./thread-list");

/** A quick typist's gap between keys, and a pause long enough for any search debounce. */
const KEY_GAP_MS = 40;
const PAUSE_MS = 1000;

/** Types `text` one character at a time, faster than the debounce. */
const typeQuickly = (text: string, from = "") => {
    for (let index = 1; index <= text.length; index += 1) {
        act(() => {
            useThreadListUIStore.getState().setSearchQuery(from + text.slice(0, index));
            vi.advanceTimersByTime(KEY_GAP_MS);
        });
    }
};

const settle = async () => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(PAUSE_MS);
    });
};

beforeEach(() => {
    vi.useFakeTimers();
    listRenders.length = 0;
    searches.length = 0;
    sharedView.isShared = false;
    useThreadListUIStore.getState().reset();
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

const renderList = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
        <QueryClientProvider client={queryClient}>
            <ThreadList />
        </QueryClientProvider>,
    );
};

/** Answers every search asked so far, each with a result named after its query. */
const answerAll = async () => {
    await act(async () => {
        for (const search of searches) {
            search.respond([`${search.query} result`]);
        }

        await vi.advanceTimersByTimeAsync(0);
    });
};

describe("the sidebar search", () => {
    it("asks the server once for five characters typed quickly", async () => {
        renderList();

        typeQuickly("hello");
        await settle();

        expect(searches.map((search) => search.query)).toStrictEqual(["hello"]);
    });

    it("asks the server for nothing while the Shared view is on, for a thread search or a message search", async () => {
        sharedView.isShared = true;
        renderList();

        typeQuickly("hello");
        await settle();
        act(() => {
            useThreadListUIStore.getState().setSearchType("messages");
        });
        await settle();

        expect(searches).toStrictEqual([]);
    });

    it("keeps the Shared view inside the file drop zone, so a drop over it starts a new chat with the files", async () => {
        sharedView.isShared = true;
        renderList();
        await settle();

        const file = new File(["a"], "report.txt", { type: "text/plain" });
        const stand = screen.getByRole("list", { name: "Shared stand-in" });

        expect(within(screen.getByTestId("thread-list-drop-zone")).getByRole("list", { name: "Shared stand-in" })).toBe(stand);

        fireEvent.drop(stand, { dataTransfer: { files: [file], items: [{ getAsFile: () => file, kind: "file", type: file.type }], types: ["Files"] } });
        await settle();

        expect(composerAttach.mock.calls.map(([request]) => request.files)).toStrictEqual([[file]]);
    });

    it("ends a selection made on Mine when the view is Shared from the start, by the saved choice", async () => {
        act(() => {
            useThreadListUIStore.getState().enterSelectionMode();
        });
        sharedView.isShared = true;
        renderList();
        await settle();

        expect(useThreadListUIStore.getState().isSelectionMode).toBe(false);
    });

    it("never gives the list a search without an answer to show: every thread until the first, then the last answer until the next", async () => {
        renderList();

        typeQuickly("hello");
        await settle();
        await answerAll();

        // A second burst: the first answer stays on screen until the second arrives.
        typeQuickly(" there", "hello");
        await settle();
        await answerAll();

        expect(listRenders.filter((props) => props.searchQuery !== "" && props.threadSearchResults === undefined)).toStrictEqual([]);
        expect(listRenders.at(-1)).toMatchObject({ searchQuery: "hello there", threadSearchResults: { page: [{ title: "hello there result" }] } });
    });
});

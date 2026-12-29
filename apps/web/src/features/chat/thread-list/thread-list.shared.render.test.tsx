// @vitest-environment jsdom

/** The thread list while the Shared view is on: files dropped on it, and a selection made in the own list. */
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useThreadListUIStore } from "./stores/thread-list-ui-store";

const composerAttach = vi.hoisted(() => vi.fn());

/** Which side of the sidebar is on. */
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
    return { default: () => null };
});

const { default: ThreadList } = await import("./thread-list");

const PAUSE_MS = 1000;

const settle = async () => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(PAUSE_MS);
    });
};

beforeEach(() => {
    vi.useFakeTimers();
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

describe("the thread list in the Shared view", () => {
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
});

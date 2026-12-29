// @vitest-environment jsdom

/** The row's quick actions are icon-only buttons and the rest are menu items; each needs an accessible name of its own. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MouseEventHandler } from "react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearComposerDrafts, saveComposerDraft } from "@/features/chat/split/composer-drafts";
import { useSplitLayoutStore } from "@/features/chat/split/split-layout-store";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { GroupProjectContext, GroupToReviewContext, ThreadRowHintsContext } from "./contexts/thread-row-hints-context";
import { clearAnswers, scheduleAnswer } from "./lib/pending-answers";

const LINKED_PULL_REQUESTS = /Linked pull requests/u;
const COPY_AS_MARKDOWN = /^Copy as Markdown/u;
const PULL_REQUEST_CHOICE = /changes$/u;
const SNOOZED_UNTIL = /Snoozed until/u;
const PROJECT_NAME = /Q1 Launch/u;
const PROJECT_OR_MODEL = /Q1 Launch|deep-model-2/u;

const navigate = vi.hoisted(() => vi.fn());

const linkedPullRequests = vi.hoisted(() => {
    return { count: 0, open: 0 };
});

// The options menu reads the follow state; these tests are about the row, not the follow items.
vi.mock("./use-regenerate-title", () => {
    return {
        default: () => {
            return { isLocal: false, isPending: false, regenerate: () => {} };
        },
    };
});

vi.mock("../follows/use-thread-follow", () => {
    return {
        useThreadFollow: () => {
            return { error: null, isPending: false, setState: () => {}, state: undefined };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray) => strings[0] };
});

const activeLocale = vi.hoisted(() => {
    return { value: "en" };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        Plural: () => null,
        useLingui: () => {
            return { i18n: { _: (value: string) => value, locale: activeLocale.value }, t };
        },
    };
});

vi.mock("@neore/backend/api", () => {
    return { api: { chat: { functions: { regenerateThreadTitle: {}, updateThread: {} }, side_chat: { createSideChat: {} } } } };
});

vi.mock("@/features/develop/components/pull-request-counts", () => {
    return {
        useOpenPullRequestCount: () => linkedPullRequests.open,
        usePullRequestCount: () => linkedPullRequests.count,
    };
});

/** What the list's one `getWaitingDetails` read says of this row's chat (undefined: nothing, as before it answers). */
const waitingDetail = vi.hoisted(() => {
    return { value: undefined as { count: number; preview?: string; since: number; threadId: string } | undefined };
});

vi.mock("./contexts/waiting-details-context", () => {
    return { useWaitingDetail: () => waitingDetail.value };
});

/** The branch toggle's name starts with its visible count ("2 branches, …"), so it is matched by its end. */
const EXPAND_BRANCHES_NAME = /Expand branches: Quarterly plan$/u;
const COLLAPSE_BRANCHES_NAME = /Collapse branches: Quarterly plan$/u;

// The row reads the model name from the cached gateway catalog; these tests have none.
vi.mock("@/hooks/use-cached-model-name", () => {
    return { default: (): undefined => undefined };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { isPending: false, mutate: () => {}, mutateAsync: async () => {} };
        },
        useQueryClient: () => {
            // A hovered row asks for its chat after a moment; one that is cached needs no request.
            return { getQueryData: () => true };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        // The thread title is a router link (#548); it renders as a plain anchor here.
        Link: ({
            "aria-describedby": describedBy,
            children,
            className,
            onAuxClick,
            to,
        }: {
            "aria-describedby"?: string;
            children: unknown;
            className?: string;
            onAuxClick?: MouseEventHandler;
            to: string;
        }) => (
            <a aria-describedby={describedBy} className={className} href={to} onAuxClick={onAuxClick}>
                {children as never}
            </a>
        ),
        useLocation: (options?: { select?: (location: { pathname: string }) => unknown }) => {
            const location = { pathname: "/chat" };

            return options?.select ? options.select(location) : location;
        },
        useNavigate: () => navigate,
        useRouter: () => {
            return { navigate, preloadRoute: async () => {}, state: { location: { pathname: "/chat" } } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const entry = {
        mutationOptions: () => {
            return {};
        },
        queryKey: () => [],
    };

    return {
        createLunoraQueryOptions: () => {
            return {};
        },
        useLunoraActionOptions: () => {
            return {};
        },
        useCRPC: () => {
            return {
                agent: { thread_lock: { lockThread: entry } },
                chat: {
                    functions: { abortThreadStream: entry, convertTemporaryToPermanent: entry, getThread: entry, regenerateThreadTitle: entry },
                    thread_state: { markThreadUnread: entry, markThreadViewed: entry, snoozeThread: entry, unsnoozeThread: entry },
                },
            };
        },
        useLunora: () => {
            return {};
        },
    };
});

const unlock = vi.hoisted(() => {
    return { proof: undefined as string | undefined };
});

vi.mock("@neore/client-runtime", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("@neore/client-runtime")>()),
        forgetUnlockProof: () => {},
        useUnlockProof: () => unlock.proof,
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: () => {}, showSuccess: () => {} };
});

vi.mock("@/hooks/use-has-opened", () => {
    return { useHasOpened: () => false };
});

const userSettings = vi.hoisted(() => {
    return { value: undefined as Record<string, boolean> | undefined };
});

vi.mock("./hooks/use-confirm-before-delete", () => {
    return {
        useConfirmBeforeDelete: () => userSettings.value?.confirmBeforeDeleteChat !== false,
    };
});

// Shows its confirm button only while open, as the real dialog is shown only when a delete asks first.
vi.mock("@/components/delete-confirmation-dialog", () => {
    return {
        default: ({ onConfirm, open }: { onConfirm: () => void; open: boolean }) =>
            open ? (
                <button onClick={onConfirm} type="button">
                    Confirm delete
                </button>
            ) : null,
    };
});

vi.mock("@/features/chat/core/stores/prompt-queue-store", () => {
    return {
        usePromptQueueStore: {
            getState: () => {
                return { queues: {}, setPaused: () => {} };
            },
        },
    };
});

vi.mock("@/features/chat/lock/thread-lock-dialog", () => {
    return { ThreadLockDialog: () => null };
});

vi.mock("@/features/chat/tags/thread-categories", () => {
    return { THREAD_CATEGORY_LABELS: {} };
});

// A fixed minute, so a time label does not depend on when the test runs.
const NOW = Date.UTC(2026, 10, 5, 12, 0, 0);

vi.mock("./hooks/use-minute-clock", () => {
    return { default: () => NOW };
});

vi.mock("@/features/chat/tags/thread-tag-chips", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/tags/thread-tags-menu", () => {
    return { ThreadTagsMenuItems: () => null, default: () => null };
});

vi.mock("@/features/projects/components/move-to-project-dialog", () => {
    return { default: () => null };
});

vi.mock("./message-search-matches", () => {
    return { default: () => null };
});

vi.mock("./sortable-thread-item", () => {
    return { default: vi.fn(() => null) };
});

/** Set while a test acts as an admin impersonating the signed-in user. */
const impersonation = vi.hoisted(() => {
    return { active: false };
});

vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonating: () => impersonation.active };
});

/** The thread whose options menu the list has open, as the context-menu key sets it. */
const uiState = vi.hoisted(() => {
    return { optionsMenuThreadId: null as string | null, searchQuery: "" };
});

vi.mock("./stores/thread-list-ui-store", () => {
    return {
        selectSetShowManageTagsDialog: () => {},
        useThreadListUIStore: Object.assign(
            (selector: (state: Record<string, unknown>) => unknown) =>
                selector({ optionsMenuThreadId: uiState.optionsMenuThreadId, setOptionsMenuThreadId: () => {}, setRenameThreadId: () => {} }),
            {
                getState: () => {
                    return { searchQuery: uiState.searchQuery, searchType: "threads" };
                },
            },
        ),
    };
});

const { default: ThreadNode } = await import("./thread-node");
const { readRecentSearches, startRecentSearches } = await import("./lib/recent-searches");
const { isOwnAvatarSource } = await import("./thread-participants");
const { KeyboardSelectionProvider } = await import("./contexts/keyboard-selection-context");

const SNOOZE_BUTTON = /^Snooze chat/u;
const MORE_REQUESTS_MARK = /^\+\d/u;
const SHARED_WITH = /^Shared with/u;

/** Renders the row with its options menu open, as the context-menu key leaves it; the row's actions are items in it. */
const renderWithMenu = (ui: React.ReactElement) => {
    const matchMedia = vi.fn((query: string) => {
        return { addEventListener: () => {}, matches: query === "(hover: hover)", removeEventListener: () => {} };
    });

    vi.stubGlobal("matchMedia", matchMedia);
    // An open menu positions itself with a ResizeObserver, which it constructs.
    vi.stubGlobal(
        "ResizeObserver",
        // A constructor mock must be a `function`, not an arrow.
        // eslint-disable-next-line prefer-arrow-callback
        vi.fn(function ResizeObserverStub() {
            return { disconnect: vi.fn(), observe: vi.fn(), unobserve: vi.fn() };
        }),
    );
    uiState.optionsMenuThreadId = "t1";

    return render(ui);
};
const TOUCH_CLASSES = /pointer-coarse|hover:none/u;

const child = { branchPoint: 0, branchType: "branch", children: [], createdAt: 0, depth: 1, status: "idle", threadId: "c1", title: "Child" };

const baseProps = {
    expandedThreads: new Set<string>(),
    handleCreateBranch: () => {},
    handleDeleteThread: () => {},
    handleDownloadThread: () => {},
    handlePinThread: () => {},
    handleThreadToggle: () => {},
    handleUnpinThread: () => {},
    isSelected: false,
    isSelectionMode: false,
    loadingStates: {
        archiving: new Set<string>(),
        branching: new Set<string>(),
        deleting: new Set<string>(),
        downloading: new Set<string>(),
        pinning: new Set<string>(),
        reordering: false,
    },
    node: {
        branchPoint: 0,
        branchType: "root",
        children: [child],
        createdAt: 0,
        depth: 0,
        expiresAt: Date.now() + 3_600_000,
        status: "idle",
        threadId: "t1",
        title: "Quarterly plan",
    },
    searchQuery: "",
    selectedThreadIds: new Set<string>(),
    toggleExpanded: () => {},
    updateThread: () => {},
};

/** The thread list beside the row, which takes the row away when it is deleted, as the optimistic deletion does. */
const RowHost = () => {
    const [deleted, setDeleted] = useState(false);

    return (
        <>
            <button data-new-thread="" type="button">
                New chat
            </button>
            {!deleted && <ThreadNode {...baseProps} handleDeleteThread={() => setDeleted(true)} />}
        </>
    );
};

// jsdom has no layout, so nothing has a client rect; the focus-handoff helpers ask whether a control is drawn (`thread-search-target.ts`).
Object.defineProperty(Element.prototype, "getClientRects", { configurable: true, value: () => [{}] });

describe("ThreadNode opened from a search", () => {
    afterEach(() => {
        cleanup();
        uiState.optionsMenuThreadId = null;
        vi.unstubAllGlobals();
        uiState.searchQuery = "";
        localStorage.clear();
    });

    it("keeps the search as its title link opens the chat, and nothing when no search runs", () => {
        const stop = startRecentSearches("alice");

        render(<ThreadNode {...baseProps} />);
        fireEvent.click(screen.getByRole("link", { name: "Quarterly plan" }));

        expect(readRecentSearches("alice")).toStrictEqual([]);

        uiState.searchQuery = "quarter";
        fireEvent.click(screen.getByRole("link", { name: "Quarterly plan" }));

        expect(readRecentSearches("alice")).toStrictEqual([{ query: "quarter", type: "threads" }]);

        // The middle button opens a new tab, which is no click.
        uiState.searchQuery = "plan";
        fireEvent(screen.getByRole("link", { name: "Quarterly plan" }), new MouseEvent("auxclick", { bubbles: true, button: 1 }));

        expect(readRecentSearches("alice")[0]).toStrictEqual({ query: "plan", type: "threads" });

        stop();
    });

    it("keeps nothing as a row action is used, which opens no chat", () => {
        const stop = startRecentSearches("alice");

        uiState.searchQuery = "quarter";
        renderWithMenu(<ThreadNode {...baseProps} />);
        // Clicks in the menu bubble to the row through React, past the portal.
        fireEvent.click(screen.getByRole("menuitem", { name: "Create branch: Quarterly plan" }));
        fireEvent.click(screen.getByRole("button", { name: EXPAND_BRANCHES_NAME }));

        expect(readRecentSearches("alice")).toStrictEqual([]);

        stop();
    });
});

describe("ThreadNode delete confirmation", () => {
    beforeEach(() => {
        userSettings.value = undefined;
    });

    afterEach(() => {
        cleanup();
        uiState.optionsMenuThreadId = null;
        vi.unstubAllGlobals();
    });

    it("asks first by default, and deletes only once the dialog is confirmed", () => {
        const handleDeleteThread = vi.fn();

        renderWithMenu(<ThreadNode {...baseProps} handleDeleteThread={handleDeleteThread} />);

        fireEvent.click(screen.getByRole("menuitem", { name: "Delete chat: Quarterly plan" }));

        expect(handleDeleteThread).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));

        expect(handleDeleteThread).toHaveBeenCalledWith("t1");
    });

    it("deletes at once, with no dialog, when the setting is saved as off", () => {
        userSettings.value = { confirmBeforeDeleteChat: false };
        const handleDeleteThread = vi.fn();

        renderWithMenu(<ThreadNode {...baseProps} handleDeleteThread={handleDeleteThread} />);

        fireEvent.click(screen.getByRole("menuitem", { name: "Delete chat: Quarterly plan" }));

        expect(handleDeleteThread).toHaveBeenCalledWith("t1");
        expect(screen.queryByRole("button", { name: "Confirm delete" })).toBeNull();
    });

    it("moves focus to the New chat button when a delete at once takes the focused row away", async () => {
        userSettings.value = { confirmBeforeDeleteChat: false };

        renderWithMenu(<RowHost />);

        const deleteItem = screen.getByRole("menuitem", { name: "Delete chat: Quarterly plan" });

        deleteItem.focus();
        fireEvent.click(deleteItem);

        // The menu hands focus back to its trigger as it closes; the New chat button takes it again once that has happened.
        // eslint-disable-next-line testing-library/no-node-access -- focus placement (document.activeElement) is what this test asserts
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "New chat" })));
    });

    it("moves focus to the New chat button after a confirmed delete, since the row's item that opened the dialog leaves", async () => {
        renderWithMenu(<RowHost />);

        fireEvent.click(screen.getByRole("menuitem", { name: "Delete chat: Quarterly plan" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));

        // eslint-disable-next-line testing-library/no-node-access -- focus placement (document.activeElement) is what this test asserts
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "New chat" })));
    });
});

describe("ThreadNode", () => {
    it("shows the linked pull request count with an accessible label, and none for a thread with no link", () => {
        linkedPullRequests.count = 2;
        const { unmount } = render(<ThreadNode {...baseProps} />);

        expect(screen.getByLabelText("Linked pull requests: 2").textContent).toContain("2");
        unmount();

        linkedPullRequests.count = 0;
        render(<ThreadNode {...baseProps} />);

        expect(screen.queryByLabelText(LINKED_PULL_REQUESTS)).toBeNull();
        linkedPullRequests.count = 0;
    });

    it("says which pull request a search named when the thread is linked to it", () => {
        const { unmount } = render(<ThreadNode {...baseProps} node={{ ...baseProps.node, linkedPullRequest: { number: 4127, repository: "octo/hello" } }} />);

        // The repository is the badge's title and, for a screen reader, part of the title link's description.
        expect(screen.getByTitle("octo/hello").textContent).toBe("PR #4127 octo/hello");
        expect(screen.getByRole("link", { name: "Quarterly plan" }).getAttribute("aria-describedby")).toBe(screen.getByTitle("octo/hello").id);
        expect(screen.queryByLabelText("Reorder: Quarterly plan")).toBeNull();
        unmount();

        render(<ThreadNode {...baseProps} />);

        expect(screen.queryByTitle("octo/hello")).toBeNull();
    });

    it.each(["Expand branches", "Pin chat", "Archive chat"])("names the %s button after its thread", (action) => {
        render(<ThreadNode {...baseProps} />);

        // The branch toggle's name starts with its visible count, so it is matched by its end.
        expect(screen.getByRole("button", { name: new RegExp(`${action}: Quarterly plan$`) })).toBeTruthy();
    });

    it("keeps only Pin, Snooze, Archive and the options menu as quick actions, and no old icon button", () => {
        render(<ThreadNode {...baseProps} node={{ ...baseProps.node, lastReplyAt: 1 }} />);

        for (const action of ["Create branch", "Move to project", "Download chat", "Convert to permanent", "Delete chat", "Chat lock"]) {
            expect(screen.queryByRole("button", { name: `${action}: Quarterly plan` })).toBeNull();
        }

        for (const action of ["Pin chat", "Snooze chat", "Archive chat"]) {
            expect(screen.getByRole("button", { name: `${action}: Quarterly plan` })).toBeTruthy();
        }
    });

    describe("with a reply nobody has read", () => {
        const unread = { ...baseProps.node, children: [], lastReplyAt: 1 };
        // eslint-disable-next-line testing-library/no-node-access -- the dot has no role or text: it is the decoration before the "Unread" text
        const dotOf = () => screen.getByText("Unread").previousElementSibling;

        it("marks the row with a dot and the hidden word", () => {
            render(<ThreadNode {...baseProps} node={unread} />);

            expect(dotOf()).toBeTruthy();
        });

        it("drops the dot but keeps the hidden word inside To review, where every chat is unread", () => {
            render(
                <GroupToReviewContext value>
                    <ThreadNode {...baseProps} node={unread} />
                </GroupToReviewContext>,
            );

            expect(screen.getByText("Unread")).toBeTruthy();
            expect(dotOf()).toBeNull();
        });

        it("keeps the dot on a branch below a chat in To review, which may not have been read", () => {
            render(
                <GroupToReviewContext value>
                    <ThreadNode {...baseProps} node={{ ...unread, branchType: "branch", depth: 1 }} />
                </GroupToReviewContext>,
            );

            expect(dotOf()).toBeTruthy();
        });
    });

    describe("with its options menu open", () => {
        afterEach(() => {
            cleanup();
            uiState.optionsMenuThreadId = null;
            vi.unstubAllGlobals();
        });

        it.each(["Create branch", "Move to project", "Download chat", "Convert to permanent", "Delete chat", "Chat lock"])(
            "holds %s as a menu item named after its thread",
            (action) => {
                renderWithMenu(<ThreadNode {...baseProps} />);

                expect(screen.getByRole("menuitem", { name: `${action}: Quarterly plan` })).toBeTruthy();
            },
        );

        it.each([
            ["Mark as read", 10],
            ["Mark as unread", 30],
        ])("offers %s, by whether the latest reply was seen", (action, lastViewedAt) => {
            const { unmount } = renderWithMenu(<ThreadNode {...baseProps} node={{ ...baseProps.node, lastReplyAt: 20, lastViewedAt }} />);

            expect(screen.getByRole("menuitem", { name: `${action}: Quarterly plan` })).toBeTruthy();
            unmount();

            renderWithMenu(<ThreadNode {...baseProps} />);
            expect(screen.queryByRole("menuitem", { name: `${action}: Quarterly plan` })).toBeNull();
        });

        it("holds the tags as a submenu on a permanent chat, and an inert item that says why on a temporary one", () => {
            const { unmount } = renderWithMenu(<ThreadNode {...baseProps} />);

            expect(screen.getByRole("menuitem", { name: "Tags unavailable for temporary chats: Quarterly plan" })).toBeTruthy();
            unmount();

            renderWithMenu(<ThreadNode {...baseProps} node={{ ...baseProps.node, expiresAt: undefined }} />);

            expect(screen.getByRole("menuitem", { name: "Tags for Quarterly plan" })).toBeTruthy();
        });

        it("hides archive, delete and the lock menu from an admin impersonating the owner, as the server refuses them", () => {
            impersonation.active = true;
            renderWithMenu(<ThreadNode {...baseProps} />);
            impersonation.active = false;

            expect(screen.queryByRole("button", { name: "Archive chat: Quarterly plan" })).toBeNull();

            for (const action of ["Delete chat", "Chat lock"]) {
                expect(screen.queryByRole("menuitem", { name: `${action}: Quarterly plan` })).toBeNull();
            }

            expect(screen.getByRole("menuitem", { name: "Download chat: Quarterly plan" })).toBeTruthy();
        });

        it("keeps the lock menu for an admin impersonating the owner of a locked chat, so they can still unlock it to read", () => {
            impersonation.active = true;
            renderWithMenu(<ThreadNode {...baseProps} node={{ ...baseProps.node, lockedAt: 1 }} />);
            impersonation.active = false;

            expect(screen.getByRole("menuitem", { name: "Chat lock: locked: Locked chat" })).toBeTruthy();
        });
    });

    it("offers Copy as Markdown on a locked chat once it is unlocked", () => {
        const node = { ...baseProps.node, lockedAt: 1 };

        renderWithMenu(<ThreadNode {...baseProps} node={node} />);
        expect(screen.queryByRole("menuitem", { name: COPY_AS_MARKDOWN })).toBeNull();

        cleanup();
        unlock.proof = "proof";
        renderWithMenu(<ThreadNode {...baseProps} node={node} />);
        unlock.proof = undefined;

        expect(screen.getByRole("menuitem", { name: COPY_AS_MARKDOWN })).toBeTruthy();
    });

    it("words the time since the last activity in short form, in the title's line", () => {
        render(<ThreadNode {...baseProps} node={{ ...baseProps.node, lastReplyAt: NOW - 5 * 60_000 }} />);

        expect(screen.getByText("5m")).toBeTruthy();
    });

    it("shows the people a chat is shared with: two faces, a +n for the rest, and the names by label", () => {
        const people = [{ name: "Ada Lovelace", userId: "u1" }, { name: "Bob Ross", userId: "u2" }, { userId: "u3" }];

        render(<ThreadNode {...baseProps} node={{ ...baseProps.node, participants: { count: 5, coverage: "complete", people } }} />);

        const mark = screen.getByRole("img", { name: "Shared with Ada Lovelace, Bob Ross, Someone, and 2 more" });

        expect(mark.textContent).toContain("+3");
    });

    it("loads a grantee's picture only from the app's own storage, else draws the generated face", () => {
        const people = [
            { image: "https://tracker.example/pixel.png", name: "Ada", userId: "u1" },
            { image: "data:image/png;base64,AAAA", name: "Bob", userId: "u2" },
        ];

        render(<ThreadNode {...baseProps} node={{ ...baseProps.node, participants: { count: 2, coverage: "complete", people } }} />);

        // The row draws with a foreign picture URL in its data; which sources may load is decided by `isOwnAvatarSource`.
        expect(screen.getByRole("img", { name: "Shared with Ada and Bob" })).toBeTruthy();
        expect(isOwnAvatarSource("data:image/png;base64,AAAA")).toBe(true);
        expect(isOwnAvatarSource("/avatars/ada.png")).toBe(true);
        expect(isOwnAvatarSource("//tracker.example/pixel.png")).toBe(false);
        expect(isOwnAvatarSource(String.raw`/\evil.example/a.png`)).toBe(false);
        expect(isOwnAvatarSource("/\t/evil.example/a.png")).toBe(false);
        expect(isOwnAvatarSource("/\n/evil.example/a.png")).toBe(false);
        expect(isOwnAvatarSource("/avatars/x.png")).toBe(true);
        expect(isOwnAvatarSource("https://tracker.example/pixel.png")).toBe(false);
        expect(isOwnAvatarSource("data:text/html;base64,AAAA")).toBe(false);
    });

    it("writes the +n of the hidden people in the active locale's digits", () => {
        activeLocale.value = "ar-EG";

        try {
            render(
                <ThreadNode
                    {...baseProps}
                    node={{
                        ...baseProps.node,
                        participants: {
                            count: 14,
                            coverage: "complete",
                            people: [
                                { name: "Ada", userId: "u1" },
                                { name: "Bob", userId: "u2" },
                            ],
                        },
                    }}
                />,
            );

            expect(screen.getByRole("img", { name: SHARED_WITH }).textContent).toContain("+١٢");
        } finally {
            activeLocale.value = "en";
        }
    });

    it("keeps the known names when not every grant was read, and words the +n as a floor", () => {
        const { unmount } = render(
            <ThreadNode
                {...baseProps}
                node={{ ...baseProps.node, participants: { count: 1, coverage: "incomplete", people: [{ name: "Ada", userId: "u1" }] } }}
            />,
        );

        expect(screen.getByRole("img", { name: "Shared with Ada and more people" })).toBeTruthy();
        expect(screen.getByRole("img", { name: "Shared with Ada and more people" }).textContent).toContain("+");
        unmount();

        render(
            <ThreadNode
                {...baseProps}
                node={{
                    ...baseProps.node,
                    participants: {
                        count: 9,
                        coverage: "incomplete",
                        people: [
                            { name: "Ada", userId: "u1" },
                            { name: "Bob", userId: "u2" },
                        ],
                    },
                }}
            />,
        );

        // A floor, not a total: "+7+", where a complete count of 9 would read "+7".
        expect(screen.getByRole("img", { name: "Shared with Ada, Bob, and more people" }).textContent).toContain("+7+");
    });

    it("describes the title link with who the chat is shared with, and only on a shared chat", () => {
        const { unmount } = render(
            <ThreadNode
                {...baseProps}
                node={{
                    ...baseProps.node,
                    participants: {
                        count: 2,
                        coverage: "complete",
                        people: [
                            { name: "Ada", userId: "u1" },
                            { name: "Bob", userId: "u2" },
                        ],
                    },
                }}
            />,
        );

        expect(screen.getByRole("link", { name: "Quarterly plan" }).getAttribute("aria-describedby")).toBeTruthy();
        expect(screen.getByRole("link", { name: "Quarterly plan", description: "Shared with Ada and Bob" })).toBeTruthy();
        unmount();

        render(<ThreadNode {...baseProps} />);

        expect(screen.getByRole("link", { name: "Quarterly plan" }).hasAttribute("aria-describedby")).toBe(false);
    });

    it("shows no people mark on a chat that is not shared", () => {
        render(<ThreadNode {...baseProps} />);

        expect(screen.queryByRole("img", { name: SHARED_WITH })).toBeNull();
    });

    it("puts what is attached to the thread in a second line: branches, host runner and linked pull requests", () => {
        linkedPullRequests.count = 3;
        render(<ThreadNode {...baseProps} node={{ ...baseProps.node, runner: "host" }} />);
        linkedPullRequests.count = 0;

        expect(screen.getByText("Runs on your computer")).toBeTruthy();
        expect(screen.getByLabelText("Linked pull requests: 3")).toBeTruthy();
        expect(screen.getByRole("button", { name: EXPAND_BRANCHES_NAME })).toBeTruthy();
    });

    describe("with a detail in the second line", () => {
        const plain = { ...baseProps.node, children: [], expiresAt: undefined };
        const DEFAULT = "acme/fast-model-1";
        const OTHER = "acme/deep-model-2";

        /** The row as the list renders it: the hints the list answered once, and the project section the row sits in. */
        const renderIn = (node: object, { defaultModels = [DEFAULT], group }: { defaultModels?: string[] | null; group?: string } = {}) =>
            render(
                <ThreadRowHintsContext
                    value={{
                        computers: new Map([
                            ["d-laptop", { isServer: false, name: "MacBook Pro" }],
                            ["d-server", { isServer: true, name: "nova" }],
                        ]),
                        defaultModels: defaultModels === null ? undefined : new Set(defaultModels),
                        projects: new Map([["p1", { color: "#2f6df2", title: "Q1 Launch" }]]),
                    }}
                >
                    <GroupProjectContext value={group}>
                        <ThreadNode {...baseProps} node={{ ...plain, ...node }} />
                    </GroupProjectContext>
                </ThreadRowHintsContext>,
            );

        it("says nothing for a plain chat on the default model, so no row repeats the model every other row has", () => {
            renderIn({ model: DEFAULT });

            expect(screen.queryByText("fast-model-1")).toBeNull();
            expect(screen.queryByText("Claude Sonnet 4.5")).toBeNull();
        });

        it("names the model when it is not the default", () => {
            renderIn({ model: OTHER });

            expect(screen.getByText("deep-model-2")).toBeTruthy();
        });

        it("says nothing for an image chat on the user's image default, which is a default of its own kind", () => {
            renderIn({ model: OTHER }, { defaultModels: [DEFAULT, OTHER] });

            expect(screen.queryByText("deep-model-2")).toBeNull();
        });

        it("names no model before the default is known, so none shows and goes", () => {
            renderIn({ model: OTHER }, { defaultModels: null });

            expect(screen.queryByText("deep-model-2")).toBeNull();
        });

        it("follows the agent a thread was switched to, not the model it was created on", () => {
            renderIn({ activeAgent: { model: DEFAULT }, model: OTHER });

            expect(screen.queryByText("deep-model-2")).toBeNull();
        });

        it("says Auto for a thread on Auto", () => {
            renderIn({ autoModel: true, model: DEFAULT });

            expect(screen.getByText("Auto")).toBeTruthy();
        });

        it("names the project of a row that sits outside its project's section, with the model when that differs", () => {
            renderIn({ model: OTHER, projectId: "p1" });

            expect(screen.getByText("Q1 Launch")).toBeTruthy();
            expect(screen.getByText("deep-model-2")).toBeTruthy();
        });

        it("leaves the project out inside its own section, which names it already", () => {
            renderIn({ model: DEFAULT, projectId: "p1" }, { group: "p1" });

            expect(screen.queryByText(PROJECT_NAME)).toBeNull();
        });

        it("names the project of a thread on your computer and not its model, which is the coding agent's", () => {
            renderIn({ model: OTHER, projectId: "p1", runner: "host" });

            expect(screen.getByText("Runs on your computer")).toBeTruthy();
            expect(screen.getByText("Q1 Launch")).toBeTruthy();
            expect(screen.queryByText("deep-model-2")).toBeNull();
        });

        const CLAUDE = { hostAgentKey: "claude", hostAgentLabel: "Claude Code", runner: "host" };

        it("names the computer and the agent of a chat that runs on one", () => {
            const { unmount } = renderIn({ ...CLAUDE, hostDeviceId: "d-laptop" });

            expect(screen.getByText("MacBook Pro")).toBeTruthy();
            expect(screen.getByText("Claude Code")).toBeTruthy();
            expect(screen.queryByText("Runs on your computer")).toBeNull();
            unmount();

            renderIn({ ...CLAUDE, hostAgentKey: "in-house", hostAgentLabel: "In-house agent", hostDeviceId: "d-server" });

            expect(screen.getByText("nova")).toBeTruthy();
            expect(screen.getByText("In-house agent")).toBeTruthy();
        });

        it("says no name while the computer's is on its way, so none shows and goes", () => {
            renderIn({ ...CLAUDE, hostDeviceId: "d-unknown" });

            expect(screen.queryByText("Runs on your computer")).toBeNull();
            expect(screen.getByText("Claude Code")).toBeTruthy();
        });

        it("says when a chat last moved once, on whichever line comes first", () => {
            const { unmount } = renderIn({ projectId: "p1" });

            expect(screen.getAllByRole("time")).toHaveLength(1);
            unmount();
            renderIn({ projectId: "p1" }, { group: "p1" });

            expect(screen.getAllByRole("time")).toHaveLength(1);
        });

        it("keeps a locked chat on a computer to that", () => {
            renderIn({ ...CLAUDE, hostDeviceId: "d-laptop", lockedAt: 1, projectId: "p1" });

            expect(screen.getByText("Runs on your computer")).toBeTruthy();
            expect(screen.queryByText("MacBook Pro")).toBeNull();
            expect(screen.queryByText("Claude Code")).toBeNull();
        });

        it("shows nothing about a locked chat", () => {
            renderIn({ lockedAt: 1, model: OTHER, projectId: "p1" });

            expect(screen.queryByText(PROJECT_OR_MODEL)).toBeNull();
        });
    });

    it("lifts the open thread's card and indents a branch", () => {
        const { container, rerender } = render(<ThreadNode {...baseProps} />);

        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the surfaces are only classes on the card
        const card = (id: string) => container.querySelector(`[data-thread-id="${CSS.escape(id)}"]`)?.classList;

        // A resting row has no card of its own (only the open thread lifts one), and a 10px corner.
        expect(card("t1")?.contains("bg-transparent")).toBe(true);
        expect(card("t1")?.contains("bg-surface-row")).toBe(false);
        expect(card("t1")?.contains("rounded-[10px]")).toBe(true);
        expect(card("t1")?.contains("ml-4")).toBe(false);

        rerender(<ThreadNode {...baseProps} node={{ ...child }} />);

        expect(card("c1")?.contains("ml-4")).toBe(true);
    });

    it("offers a snooze on a root thread that has a reply, and none on a child", () => {
        const replied = { ...baseProps.node, lastReplyAt: 1 };
        const { rerender } = render(<ThreadNode {...baseProps} node={replied} />);

        expect(screen.getByRole("button", { name: "Snooze chat: Quarterly plan" })).toBeTruthy();

        rerender(<ThreadNode {...baseProps} node={{ ...child, lastReplyAt: 1 }} />);

        expect(screen.queryByRole("button", { name: SNOOZE_BUTTON })).toBeNull();
    });

    it("offers to wait for a pull request only while one is open, and says that any of several ends it", async () => {
        const user = userEvent.setup();
        const openMenu = async () => await user.click(screen.getByRole("button", { name: "Snooze chat: Quarterly plan" }));
        const choices = () => screen.queryAllByRole("menuitem", { name: PULL_REQUEST_CHOICE }).map((item) => item.textContent);

        for (const [open, offered] of [
            [0, []],
            [1, ["Snooze until its pull request changes"]],
            [2, ["Snooze until any of its pull requests changes"]],
        ] as const) {
            linkedPullRequests.open = open;

            const { unmount } = render(<ThreadNode {...baseProps} node={{ ...baseProps.node, lastReplyAt: 1 }} />);

            await openMenu();
            expect(await screen.findByRole("menuitem", { name: "Snooze 1 hour" })).toBeTruthy();
            expect(choices()).toEqual(offered);
            unmount();
        }

        linkedPullRequests.open = 0;
    });

    it("says what a snoozed chat waits for, never the time it holds, and afterwards what brought it back", () => {
        const waiting = { ...baseProps.node, snoozedUntil: Date.now() + 86_400_000, snoozePullRequestSince: 1 };
        const { rerender } = render(<ThreadNode {...baseProps} node={waiting} />);

        expect(screen.getByText("Until its pull request changes")).toBeTruthy();
        expect(screen.queryByText(SNOOZED_UNTIL)).toBeNull();

        rerender(
            <ThreadNode {...baseProps} node={{ ...baseProps.node, snoozeWake: { at: 1, number: 7, reason: "checks_failed", repository: "octo/hello" } }} />,
        );

        expect(screen.getByTitle("octo/hello").textContent).toBe("Back from its snooze. #7: checks failed");
    });

    it("marks itself when the list's arrow keys select it, and not when they select another row", () => {
        const { container, rerender } = render(
            <KeyboardSelectionProvider threadId="t1">
                <ThreadNode {...baseProps} />
            </KeyboardSelectionProvider>,
        );

        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the highlight is only a class
        expect(container.querySelector(`[data-thread-id="t1"]`)?.classList.contains("ring-2")).toBe(true);

        rerender(
            <KeyboardSelectionProvider threadId="c1">
                <ThreadNode {...baseProps} />
            </KeyboardSelectionProvider>,
        );

        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the highlight is only a class
        expect(container.querySelector(`[data-thread-id="t1"]`)?.classList.contains("ring-2")).toBe(false);
    });

    describe("when its chat is a split view pane", () => {
        const setSplit = (enabled: boolean, panes: string[], focus: number) => {
            useUIStateStore.setState((state) => {
                return { preferences: { ...state.preferences, splitViewEnabled: enabled } };
            });
            useSplitLayoutStore.setState({
                layout: {
                    focus,
                    panes: panes.map((id) => {
                        return { active: 0, tabs: [id] };
                    }),
                    sizes: {},
                },
            });
        };

        afterEach(() => {
            cleanup();
            setSplit(false, [], 0);
            clearComposerDrafts();
        });

        // eslint-disable-next-line testing-library/no-node-access -- the row root carries the data attribute
        const rowOf = () => screen.getByText("Quarterly plan").closest("[data-split-open], [role=presentation]");

        it("marks the row and labels the marker, so the state is not colour alone", () => {
            setSplit(true, ["t1", "t9"], 1);
            render(<ThreadNode {...baseProps} />);

            expect(screen.getByRole("img", { name: "Open in split view" })).toBeTruthy();
            expect(rowOf()?.hasAttribute("data-split-open")).toBe(true);
        });

        it("marks a chat that is a background tab too, since the tab strip shows it", () => {
            setSplit(true, ["t9"], 0);
            useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 0, tabs: ["t9", "t1"] }], sizes: {} } });
            render(<ThreadNode {...baseProps} />);

            expect(screen.getByRole("img", { name: "Open in split view" })).toBeTruthy();
        });

        it("shows no marker for a chat that is not a pane, or while the split view preference is off", () => {
            setSplit(true, ["t9"], 0);
            const { unmount } = render(<ThreadNode {...baseProps} />);

            expect(screen.queryByRole("img", { name: "Open in split view" })).toBeNull();
            expect(rowOf()?.hasAttribute("data-split-open")).toBe(false);
            unmount();

            setSplit(false, ["t1"], 0);
            render(<ThreadNode {...baseProps} />);

            expect(screen.queryByRole("img", { name: "Open in split view" })).toBeNull();
            expect(rowOf()?.hasAttribute("data-split-open")).toBe(false);
        });

        it("marks a chat with a parked draft, and only while the split view preference is on", () => {
            setSplit(true, ["t9"], 0);
            saveComposerDraft("t1", { composerText: "unsent" });
            const { unmount } = render(<ThreadNode {...baseProps} />);

            expect(rowOf()?.hasAttribute("data-draft")).toBe(true);
            expect(screen.getByText("Draft")).toBeTruthy();
            unmount();

            setSplit(true, ["t9"], 0);
            clearComposerDrafts();
            render(<ThreadNode {...baseProps} />);

            expect(rowOf()?.hasAttribute("data-draft")).toBe(false);
            expect(screen.queryByText("Draft")).toBeNull();
            cleanup();

            setSplit(false, ["t9"], 0);
            saveComposerDraft("t1", { composerText: "unsent" });
            render(<ThreadNode {...baseProps} />);

            expect(rowOf()?.hasAttribute("data-draft")).toBe(false);
            expect(screen.queryByText("Draft")).toBeNull();
        });

        it("focuses the pane on a click, and leaves focus alone on a Ctrl-click", () => {
            setSplit(true, ["t1", "t9"], 1);
            render(<ThreadNode {...baseProps} />);

            fireEvent.click(screen.getByText("Quarterly plan"), { ctrlKey: true });

            expect(useSplitLayoutStore.getState().layout.focus).toBe(1);

            fireEvent.click(screen.getByText("Quarterly plan"));

            expect(useSplitLayoutStore.getState().layout.focus).toBe(0);
        });

        it("navigates to a chat that is not the page's, so the split view focuses its pane on the route change", () => {
            setSplit(true, ["t1", "t9"], 1);
            render(<ThreadNode {...baseProps} />);

            fireEvent.click(rowOf() as HTMLElement);

            expect(navigate).toHaveBeenCalledWith({ params: { threadId: "t1" }, search: {}, to: "/chat/$threadId" });
        });
    });

    it("flips the expand label and state when the branches are open", () => {
        render(<ThreadNode {...baseProps} expandedThreads={new Set(["t1"])} />);

        expect(screen.getByRole("button", { expanded: true, name: COLLAPSE_BRANCHES_NAME })).toBeTruthy();
    });

    it("says a running chat needs input when a command it left running waits for the person", () => {
        render(<ThreadNode {...baseProps} node={{ ...baseProps.node, inputNeededUntil: Date.now() + 600_000, status: "running" }} />);

        expect(screen.getByRole("status").textContent).toBe("Input needed for a command on your computer");
    });

    it("announces a thread that starts waiting for the user, and clears when it stops", () => {
        const { rerender } = render(<ThreadNode {...baseProps} />);
        const region = screen.getByRole("status");

        expect(region.textContent).toBe("");

        rerender(<ThreadNode {...baseProps} node={{ ...baseProps.node, awaitingInput: "approval" }} />);

        expect(screen.getByRole("status")).toBe(region);
        expect(region.textContent).toBe("Waiting for your approval");

        rerender(<ThreadNode {...baseProps} node={{ ...baseProps.node, awaitingInput: "question" }} />);

        expect(region.textContent).toBe("Waiting for your answer");
    });

    it("prints what a waiting chat wants under its title, once for a screen reader, and nothing on a chat that does not wait", () => {
        const { rerender } = render(<ThreadNode {...baseProps} node={{ ...baseProps.node, awaitingInput: "approval" }} />);
        const [announced, printed] = screen.getAllByText("Waiting for your approval");

        expect(announced?.getAttribute("role")).toBe("status");
        expect(printed?.getAttribute("aria-hidden")).toBe("true");

        // A run in flight shows as running, whatever it asked before.
        rerender(<ThreadNode {...baseProps} node={{ ...baseProps.node, awaitingInput: "approval", status: "running" }} />);

        expect(screen.queryByText("Waiting for your approval")).toBeNull();
    });

    describe("with details of the chat's open requests", () => {
        const QUESTION = "Which of the two plans should I use for the launch?";
        const asking = { ...baseProps.node, awaitingInput: "question" as const, lastReplyAt: NOW - 5 * 60_000 };

        afterEach(() => {
            waitingDetail.value = undefined;
        });

        it("prints the question in place of the general sentence, plainly, and keeps the announcement to the general sentence", () => {
            waitingDetail.value = { count: 1, preview: "Use <b>bold</b> or **bold**?", since: NOW - 60_000, threadId: "t1" };
            render(<ThreadNode {...baseProps} node={asking} />);

            // Text, never markup: the characters the assistant wrote are the characters on screen, in one piece: on the row's line and in
            // the title link's description.
            expect(screen.getAllByText("Use <b>bold</b> or **bold**?")).toHaveLength(2);
            expect(screen.getByRole("status").textContent).toBe("Waiting for your answer");
            expect(screen.getAllByText("Waiting for your answer")).toHaveLength(1);
        });

        it("gives the question to the title link as its description, and the status region never carries it", () => {
            waitingDetail.value = { count: 1, preview: QUESTION, since: NOW - 60_000, threadId: "t1" };
            render(<ThreadNode {...baseProps} node={asking} />);

            expect(screen.getByRole("link", { description: QUESTION, name: "Quarterly plan" })).toBeTruthy();
            expect(screen.getByRole("status").textContent).not.toContain("launch");
        });

        it("prints the general sentence when the chat has no question to show", () => {
            waitingDetail.value = { count: 1, since: NOW - 60_000, threadId: "t1" };
            render(<ThreadNode {...baseProps} node={asking} />);

            expect(screen.getAllByText("Waiting for your answer")).toHaveLength(2);
            expect(screen.getByRole("link", { name: "Quarterly plan" }).hasAttribute("aria-describedby")).toBe(false);
        });

        it("keeps an approval's general sentence, whatever text came with it", () => {
            waitingDetail.value = { count: 1, preview: QUESTION, since: NOW - 60_000, threadId: "t1" };
            render(<ThreadNode {...baseProps} node={{ ...asking, awaitingInput: "approval" }} />);

            expect(screen.getAllByText("Waiting for your approval")).toHaveLength(2);
            expect(screen.queryByText(QUESTION)).toBeNull();
        });

        it("adds how many more requests are open after the first, and nothing for one", () => {
            waitingDetail.value = { count: 3, preview: QUESTION, since: NOW - 60_000, threadId: "t1" };
            const { unmount } = render(<ThreadNode {...baseProps} node={asking} />);

            expect(screen.getByText("+2")).toBeTruthy();
            unmount();

            waitingDetail.value = { count: 1, preview: QUESTION, since: NOW - 60_000, threadId: "t1" };
            render(<ThreadNode {...baseProps} node={asking} />);

            expect(screen.queryByText(MORE_REQUESTS_MARK)).toBeNull();
        });

        it("writes the +N in the active locale's digits", () => {
            activeLocale.value = "ar-EG";
            waitingDetail.value = { count: 4, preview: QUESTION, since: NOW - 60_000, threadId: "t1" };

            try {
                render(<ThreadNode {...baseProps} node={asking} />);

                expect(screen.getByText("+٣")).toBeTruthy();
            } finally {
                activeLocale.value = "en";
            }
        });

        it("counts the time from the oldest open request, not from the last message", () => {
            waitingDetail.value = { count: 1, preview: QUESTION, since: NOW - 3 * 3_600_000, threadId: "t1" };
            render(<ThreadNode {...baseProps} node={asking} />);

            expect(screen.getByText("3h")).toBeTruthy();
            expect(screen.queryByText("5m")).toBeNull();
        });

        it("shows nothing of an old answer for a chat that no longer waits", () => {
            waitingDetail.value = { count: 3, preview: QUESTION, since: NOW - 3 * 3_600_000, threadId: "t1" };
            render(<ThreadNode {...baseProps} node={{ ...asking, awaitingInput: undefined }} />);

            expect(screen.queryByText(QUESTION)).toBeNull();
            expect(screen.queryByText("+2")).toBeNull();
            expect(screen.getByText("5m")).toBeTruthy();
        });

        it("shows a locked chat as before, its time from the last message and no text", () => {
            waitingDetail.value = { count: 3, preview: QUESTION, since: NOW - 3 * 3_600_000, threadId: "t1" };
            render(<ThreadNode {...baseProps} node={{ ...asking, lockedAt: 1 }} />);

            expect(screen.queryByText(QUESTION)).toBeNull();
            expect(screen.queryByText("+2")).toBeNull();
            expect(screen.getByText("5m")).toBeTruthy();
            expect(screen.getAllByText("Waiting for your answer")).toHaveLength(2);
        });
    });

    describe("with a way to answer an approval from the row", () => {
        const approving = { ...baseProps.node, awaitingInput: "approval" as const };

        it("offers Review for an approval, and the row's sentence stays general", () => {
            render(<ThreadNode {...baseProps} node={approving} />);

            expect(screen.getByRole("button", { name: "Review, Quarterly plan" })).toBeTruthy();
            expect(screen.getAllByText("Waiting for your approval")).toHaveLength(2);
        });

        it("starts no review while chats are being selected, but keeps the Undo of an answer that already waits", () => {
            const { rerender } = render(<ThreadNode {...baseProps} isSelectionMode node={approving} />);

            expect(screen.queryByRole("button", { name: "Review, Quarterly plan" })).toBeNull();

            scheduleAnswer({ approvalId: "approval-1", decision: "approve", threadId: approving.threadId, userId: "user-1" });

            try {
                rerender(<ThreadNode {...baseProps} isSelectionMode node={{ ...approving }} />);

                expect(screen.getByRole("button", { name: "Undo, Quarterly plan" })).toBeTruthy();
            } finally {
                clearAnswers();
            }
        });

        it.each([
            ["a question", { ...approving, awaitingInput: "question" as const }, false],
            ["a locked chat", { ...approving, lockedAt: 1 }, false],
            ["a chat that waits for nothing, or is not the person's own", { ...approving, awaitingInput: undefined }, false],
            ["a chat read by an admin acting as its owner", approving, true],
        ])("offers no Review for %s", (_name, node, impersonating) => {
            impersonation.active = impersonating;

            try {
                render(<ThreadNode {...baseProps} node={node} />);

                expect(screen.queryByRole("button", { name: "Review, Quarterly plan" })).toBeNull();
            } finally {
                impersonation.active = false;
            }
        });
    });

    /* eslint-disable testing-library/no-node-access -- where a control sits relative to the hover-only strip, and its classes, are what these assert */
    it("shows the options menu outside the hover-only action strip on a touch screen, and keeps the strip itself hidden", () => {
        render(<ThreadNode {...baseProps} />);

        const [touch, strip] = screen.getAllByRole("button", { name: "Chat options: Quarterly plan" });
        const touchWrapper = touch?.closest("span[role=presentation]");
        const stripWrapper = strip?.closest("span[role=presentation]");

        // The touch copy is not inside the strip, whose opacity would hide it; each copy shows only where the other does not.
        expect(touchWrapper?.className).toContain("[@media(hover:none)]:contents");
        expect(touchWrapper?.closest(".opacity-0")).toBeNull();
        expect(stripWrapper?.className).toContain("[@media(hover:none)]:hidden");
        expect(stripWrapper?.closest(".opacity-0")).not.toBeNull();
    });

    it("keeps the touch-screen classes off the action strip, so it never covers the title", () => {
        render(<ThreadNode {...baseProps} />);

        const strip = screen.getByRole("button", { name: "Archive chat: Quarterly plan" }).closest(".absolute");

        expect(strip?.className).toContain("opacity-0");
        expect(strip?.className).not.toMatch(TOUCH_CLASSES);
    });

    it("keeps a streaming row's stop button in reach on a touch screen, outside the hover-only strip", () => {
        render(<ThreadNode {...baseProps} node={{ ...baseProps.node, status: "running" }} />);

        const [touch, strip] = screen.getAllByRole("button", { name: "Stop generating: Quarterly plan" });

        expect(strip?.closest("span[role=presentation]")?.className).toContain("[@media(hover:none)]:hidden");
        expect(strip?.closest(".opacity-0")).not.toBeNull();
        expect(touch?.closest("span[role=presentation]")?.className).toContain("[@media(hover:none)]:contents");
        expect(touch?.closest(".opacity-0")).toBeNull();
    });
    /* eslint-enable testing-library/no-node-access */

    it.each([
        ["a screen with hover", true],
        ["a touch screen", false],
    ])("opens one options menu, never both copies, on %s", (_screen, hover) => {
        const matchMedia = vi.fn((query: string) => {
            return { addEventListener: () => {}, matches: query === "(hover: hover)" && hover, removeEventListener: () => {} };
        });

        vi.stubGlobal("matchMedia", matchMedia);
        // An open menu positions itself with a ResizeObserver, which it constructs.
        vi.stubGlobal(
            "ResizeObserver",
            // A constructor mock must be a `function`, not an arrow.
            // eslint-disable-next-line prefer-arrow-callback
            vi.fn(function ResizeObserverStub() {
                return { disconnect: vi.fn(), observe: vi.fn(), unobserve: vi.fn() };
            }),
        );
        uiState.optionsMenuThreadId = "t1";

        try {
            render(<ThreadNode {...baseProps} />);

            expect(screen.getAllByRole("menuitem", { name: "Rename" })).toHaveLength(1);
        } finally {
            uiState.optionsMenuThreadId = null;
            vi.unstubAllGlobals();
        }
    });

    it.each([
        ["offers pin and archive in the row menu on a touch screen, which has no hover strip", false, 1],
        ["leaves them to the hover strip on a screen with hover", true, 0],
    ])("%s", (_case, hover, count) => {
        vi.stubGlobal(
            "matchMedia",
            vi.fn((query: string) => {
                return { addEventListener: () => {}, matches: query === "(hover: hover)" && hover, removeEventListener: () => {} };
            }),
        );
        vi.stubGlobal(
            "ResizeObserver",
            // A constructor mock must be a `function`, not an arrow.
            // eslint-disable-next-line prefer-arrow-callback
            vi.fn(function ResizeObserverStub() {
                return { disconnect: vi.fn(), observe: vi.fn(), unobserve: vi.fn() };
            }),
        );
        uiState.optionsMenuThreadId = "t1";

        try {
            render(<ThreadNode {...baseProps} />);

            expect(screen.queryAllByRole("menuitem", { name: "Pin chat" })).toHaveLength(count);
            expect(screen.queryAllByRole("menuitem", { name: "Archive chat" })).toHaveLength(count);
        } finally {
            uiState.optionsMenuThreadId = null;
            vi.unstubAllGlobals();
        }
    });
});

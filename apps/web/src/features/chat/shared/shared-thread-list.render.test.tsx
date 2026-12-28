// @vitest-environment jsdom

/**
 * The Shared list merges the invite list and the organization list into one row per chat, follows each list's cursor to its end,
 * reads both again every minute while it is on screen, and opens a row only while the backend still admits the caller.
 */
import IconDefaults from "@neore/ui/components/icon-defaults";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Testing Library waits a tick after each user-event call, on a timer that is faked here, and only knows how to move jest's clock: this tells it how to move vitest's. `delay: null` skips user-event's own wait; neither moves the clock, which these tests read exactly.
const person = () => {
    vi.stubGlobal("jest", { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) });

    return userEvent.setup({ delay: null });
};

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const HOUR = 60 * 60 * 1000;

const backend = vi.hoisted(() => {
    return { access: vi.fn(), fullAccess: vi.fn(), invites: vi.fn(), organization: vi.fn() };
});
const router = vi.hoisted(() => {
    return { handlers: [] as (() => void)[], href: "/chat/start" };
});
const session = vi.hoisted(() => {
    return { organizationId: "org-1", userId: "me" };
});
const calls = vi.hoisted(() => {
    return { open: vi.fn(), register: vi.fn(), toastError: vi.fn() };
});

vi.mock("sonner", () => {
    return { toast: { error: calls.toastError } };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/client-runtime", () => {
    return { registerThreadShard: calls.register };
});
vi.mock("@tanstack/react-router", () => {
    return {
        useNavigate: () => calls.open,
        useRouter: () => {
            return {
                state: { location: router },
                subscribe: (_event: string, handler: () => void) => {
                    router.handlers.push(handler);

                    return () => {
                        router.handlers = router.handlers.filter((registered) => registered !== handler);
                    };
                },
            };
        },
        Link: ({
            children,
            params,
            search: _search,
            to: _to,
            ...props
        }: {
            children: ReactNode;
            params: { threadId: string };
            search?: unknown;
            to?: string;
        }) => (
            <a href={`/chat/${params.threadId}`} {...props}>
                {children}
            </a>
        ),
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthActiveOrganization: () => {
            return { data: { id: session.organizationId } };
        },
        useAuthSession: () => {
            return { data: { user: { id: session.userId } } };
        },
    };
});
vi.mock("@/features/layout/stores/ui-state-store", () => {
    return { useUIStateStore: () => undefined };
});
vi.mock("@/lib/lunora/crpc", () => {
    const list = (read: typeof backend.invites, key: string) => {
        return {
            queryOptions: (args: { cursor: string | null }) => {
                return { queryFn: async () => await read(args), queryKey: [key, args.cursor] };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                chat: {
                    sharing: {
                        getMyThreadAccess: {
                            queryOptions: (args: { threadId: string }) => {
                                return {
                                    queryFn: async () => await backend.access(args),
                                    queryKey: ["access", args.threadId],
                                };
                            },
                        },
                        // The access list is the share dialog's; opening a row must never load it.
                        getThreadAccess: {
                            queryOptions: (args: { threadId: string }) => {
                                return {
                                    queryFn: async () => await backend.fullAccess(args),
                                    queryKey: ["full-access", args.threadId],
                                };
                            },
                        },
                        listOrganizationSharedThreads: list(backend.organization, "organization"),
                        listThreadsSharedWithMe: list(backend.invites, "invites"),
                    },
                },
            };
        },
    };
});

const { useThreadListUIStore } = await import("@/features/chat/thread-list/stores/thread-list-ui-store");
const { invalidateSharedThreads } = await import("./use-shared-threads");
const { default: SharedAnnouncer } = await import("./shared-announcer");
const { default: SharedThreadList } = await import("./shared-thread-list");
const { MAX_SHARED_PAGES } = await import("./shared-threads");

const row = (threadId: string, extra: Record<string, unknown> = {}) => {
    return { owner: { name: `Owner of ${threadId}` }, ownerId: `owner-${threadId}`, threadId, ...extra };
};
const invite = (threadId: string, extra: Record<string, unknown> = {}) => row(threadId, { permission: "write", via: "invite", ...extra });
const shared = (threadId: string, extra: Record<string, unknown> = {}) => row(threadId, { permission: "read", via: "organization", ...extra });
const done = (page: unknown[]) => {
    return { continueCursor: null, isDone: true, page };
};

const holder = { client: new QueryClient(), hasSwitch: true, hasList: true };
const listTree = () => (
    <QueryClientProvider client={holder.client}>
        {/* Stand-ins for what sits around the list in the sidebar: the section bar and a control outside the list. */}
        {holder.hasSwitch && (
            <div data-section-bar="">
                <button aria-pressed="true" type="button">
                    Mine
                </button>
            </div>
        )}
        <button type="button">Outside</button>
        <button data-new-thread="" type="button">
            New chat
        </button>
        <SharedAnnouncer />
        {/* As at the root of the app: an icon is hidden from a screen reader unless it says otherwise. */}
        <IconDefaults>{holder.hasList && <SharedThreadList />}</IconDefaults>
    </QueryClientProvider>
);
const renderList = () => render(listTree());

/** What each row says, top to bottom: title, owner, time and badge, run together. */
const rowTexts = (): (string | null)[] => screen.getAllByRole("listitem").map((item) => item.textContent);
const ONE_LINK = /One/u;
const TWO_LINK = /Two/u;

/** Lets every pending read and render settle on the fake clock, without moving it: no real wait anywhere. */
const settle = async (ms = 0) => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
};

const mountList = async () => {
    const view = renderList();

    await settle();

    return view;
};

/** The click's default was not prevented, so the browser would act on it (a new tab for Ctrl, Cmd or the middle button). */
const clickLeavesDefault = (link: HTMLElement, init: Record<string, unknown>): boolean => fireEvent.click(link, init);

/** A call that answers when the test says so, so two probes can finish in either order. */
const deferred = <Answer,>() => {
    const parts = {} as { promise: Promise<Answer>; reject: (reason: unknown) => void; resolve: (answer: Answer) => void };

    parts.promise = new Promise<Answer>((resolve, reject) => {
        parts.resolve = resolve;
        parts.reject = reject;
    });

    return parts;
};

beforeEach(() => {
    holder.client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    holder.hasSwitch = true;
    holder.hasList = true;
    session.organizationId = "org-1";
    session.userId = "me";
    router.href = "/chat/start";
    router.handlers = [];
    useThreadListUIStore.getState().reset();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    backend.access.mockResolvedValue({});
});

afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    backend.invites.mockReset();
    backend.organization.mockReset();
    backend.access.mockReset();
    backend.fullAccess.mockReset();
});

describe("SharedThreadList", () => {
    it("lists one row per chat, the invite winning over the organization, newest first and rows with no time last", async () => {
        backend.invites.mockResolvedValue(
            done([invite("both", { lastActivityAt: NOW - 3 * HOUR, title: "Both, by invite" }), invite("untimed", { title: "No activity yet" })]),
        );
        backend.organization.mockResolvedValue(
            done([
                shared("both", { lastActivityAt: NOW - HOUR, title: "Both, by organization" }),
                shared("recent", { lastActivityAt: NOW - 2 * HOUR, title: "Recent" }),
                shared("untitled", { lastActivityAt: NOW - 5 * HOUR }),
            ]),
        );
        await mountList();

        expect(rowTexts()).toStrictEqual([
            "RecentOwner of recent2 hours agoCan view",
            "Both, by inviteOwner of both3 hours agoCan edit",
            "Shared chatOwner of untitled5 hours agoCan view",
            "No activity yetOwner of untimedCan edit",
        ]);
    });

    it("shows a badge and a source for each permission", async () => {
        backend.invites.mockResolvedValue(
            done([
                invite("w", { permission: "write", title: "W" }),
                invite("a", { permission: "admin", title: "A" }),
                invite("r", { permission: "read", title: "R" }),
            ]),
        );
        backend.organization.mockResolvedValue(done([shared("o", { title: "O" })]));
        await mountList();

        expect(screen.getAllByText("Can edit")).toHaveLength(2);
        expect(screen.getAllByText("Can view")).toHaveLength(2);
        expect(screen.getAllByRole("img", { name: "Shared with you" })).toHaveLength(3);
        expect(screen.getAllByRole("img", { name: "Shared with your organization" })).toHaveLength(1);
    });

    it("follows each cursor to the end, through a short page", async () => {
        backend.invites
            .mockResolvedValueOnce({ continueCursor: "c1", isDone: false, page: [] })
            .mockResolvedValueOnce({ continueCursor: "c2", isDone: false, page: [invite("one", { title: "One" })] })
            .mockResolvedValueOnce(done([invite("two", { title: "Two" })]));
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        expect(rowTexts()).toStrictEqual(["OneOwner of oneCan edit", "TwoOwner of twoCan edit"]);
        expect(backend.invites.mock.calls.map(([args]) => args.cursor)).toStrictEqual([null, "c1", "c2"]);
    });

    it("reads both lists again every minute while it is on screen", async () => {
        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        expect(backend.invites).toHaveBeenCalledTimes(1);

        await settle(59_999);

        expect(backend.invites).toHaveBeenCalledTimes(1);

        await settle(1);

        expect(backend.invites).toHaveBeenCalledTimes(2);
        expect(backend.organization).toHaveBeenCalledTimes(2);
    });

    it("routes the chat to its owner's shard and opens it once the backend admits the caller", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await settle();

        expect(backend.access).toHaveBeenCalledWith({ threadId: "one" });
        expect(backend.fullAccess).not.toHaveBeenCalled();
        expect(calls.register).toHaveBeenCalledWith("one", "owner-one");
        expect(calls.register.mock.invocationCallOrder[0]).toBeLessThan(calls.open.mock.invocationCallOrder[0] ?? 0);
        expect(calls.open.mock.calls).toStrictEqual([[{ params: { threadId: "one" }, search: {}, to: "/chat/$threadId" }]]);
    });

    it("leaves a Ctrl, Cmd or middle click to the browser, as a Mine row's link does, and still routes the chat to its shard", async () => {
        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        const link = screen.getByRole("link", { name: ONE_LINK });

        expect(clickLeavesDefault(link, { ctrlKey: true })).toBe(true);
        expect(clickLeavesDefault(link, { metaKey: true })).toBe(true);
        expect(clickLeavesDefault(link, { button: 1 })).toBe(true);
        await settle();

        expect(calls.register).toHaveBeenCalledTimes(3);
        expect(backend.access).not.toHaveBeenCalled();
        expect(calls.open).not.toHaveBeenCalled();
    });

    describe("a refused row", () => {
        const refuse = async (listed: () => void) => {
            listed();
            backend.access.mockRejectedValue(Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }));
            await mountList();
            fireEvent.click(screen.getByRole("link", { name: ONE_LINK }));
            await settle();
        };

        it("turns into 'No longer shared', takes focus, is announced, and stays so through the refetch that still lists it", async () => {
            await refuse(() => {
                backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
                backend.organization.mockResolvedValue(done([]));
            });

            expect(rowTexts()).toStrictEqual(["OneNo longer shared"]);
            // eslint-disable-next-line testing-library/no-node-access -- focus is the behaviour under test, and no query reads it
            expect(document.activeElement).toBe(screen.getAllByRole("listitem")[0]);
            // The announcement follows a moment after the refusal (the region is emptied first, so a repeat is heard).
            await settle(100);

            expect(screen.getByRole("status").textContent).toBe("One: no longer shared with you.");
            expect(calls.toastError).toHaveBeenCalledWith("This chat is no longer shared with you.");
            expect(calls.open).not.toHaveBeenCalled();
            // The refetch the refusal started has landed, and it still lists the chat as the same share.
            expect(backend.invites).toHaveBeenCalledTimes(2);
            expect(backend.organization).toHaveBeenCalledTimes(2);
            expect(screen.queryByRole("link", { name: ONE_LINK })).toBeNull();
        });

        it("drops out once a read no longer lists it, and a later re-share of it opens normally", async () => {
            await refuse(() => {
                backend.invites.mockResolvedValueOnce(done([invite("one", { title: "One" })])).mockResolvedValueOnce(done([]));
                backend.organization.mockResolvedValue(done([]));
            });

            expect(screen.getByText("Nothing has been shared with you yet.").textContent).toBe("Nothing has been shared with you yet.");

            backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
            await settle(60_000);
            await settle(10);

            expect(rowTexts()).toStrictEqual(["OneOwner of oneCan edit"]);
        });

        it("shows a re-share as another level as a live row", async () => {
            await refuse(() => {
                backend.invites
                    .mockResolvedValueOnce(done([invite("one", { title: "One" })]))
                    .mockResolvedValue(done([invite("one", { permission: "read", title: "One" })]));
                backend.organization.mockResolvedValue(done([]));
            });

            expect(rowTexts()).toStrictEqual(["OneOwner of oneCan view"]);
        });
    });

    it("announces each refusal afresh, even when two chats share a title", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([invite("one", { title: "One" }), invite("again", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        backend.access.mockRejectedValue(Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }));
        await mountList();

        const [first, second] = screen.getAllByRole("link", { name: ONE_LINK });

        await user.click(first as HTMLElement);
        await settle(100);

        expect(screen.getByRole("status").textContent).toBe("One: no longer shared with you.");

        await user.click(second as HTMLElement);
        await settle();

        // Emptied while the second refusal is on its way to the region: that is what makes it a change.
        expect(screen.getByRole("status").textContent).toBe("");

        await settle(100);

        expect(screen.getByRole("status").textContent).toBe("One: no longer shared with you.");
    });

    it("keeps the row on another failure and says the chat could not be opened", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        backend.access.mockRejectedValue(new Error("network"));
        await mountList();

        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await settle();

        expect(calls.toastError).toHaveBeenCalledWith("Could not open the chat. Try again.");
        expect(rowTexts()).toStrictEqual(["OneOwner of oneCan edit"]);
    });

    it("says so when nothing is shared", async () => {
        backend.invites.mockResolvedValue(done([]));
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        expect(screen.getByText("Nothing has been shared with you yet.").textContent).toBe("Nothing has been shared with you yet.");
    });

    it("offers a retry when a list fails", async () => {
        const user = person();

        backend.invites.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        expect(screen.getByRole("alert").textContent).toBe("Could not load the shared chats.Try again");

        await user.click(screen.getByRole("button", { name: "Try again" }));
        await settle();

        expect(rowTexts()).toStrictEqual(["OneOwner of oneCan edit"]);
    });
    it("lets only the newest open attempt navigate, whichever probe answers first", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([invite("one", { title: "One" }), invite("two", { title: "Two" })]));
        backend.organization.mockResolvedValue(done([]));
        const first = deferred<unknown>();
        const second = deferred<unknown>();

        backend.access.mockImplementation(async ({ threadId }: { threadId: string }) => await (threadId === "one" ? first : second).promise);
        await mountList();

        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await user.click(screen.getByRole("link", { name: TWO_LINK }));
        await settle();
        second.resolve({});
        await settle();
        first.resolve({});
        await settle();

        expect(calls.open.mock.calls).toStrictEqual([[{ params: { threadId: "two" }, search: {}, to: "/chat/$threadId" }]]);
    });

    it("ignores an older probe's refusal while a newer attempt is the one that counts", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([invite("one", { title: "One" }), invite("two", { title: "Two" })]));
        backend.organization.mockResolvedValue(done([]));
        const first = deferred<unknown>();

        backend.access.mockImplementation(async ({ threadId }: { threadId: string }) => {
            if (threadId === "one") {
                return await first.promise;
            }

            return {};
        });
        await mountList();

        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await user.click(screen.getByRole("link", { name: TWO_LINK }));
        await settle();
        first.reject(Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }));
        await settle();

        expect(rowTexts()).toStrictEqual(["OneOwner of oneCan edit", "TwoOwner of twoCan edit"]);
        expect(calls.toastError).not.toHaveBeenCalled();
        expect(calls.open.mock.calls).toStrictEqual([[{ params: { threadId: "two" }, search: {}, to: "/chat/$threadId" }]]);
    });

    it("forgets every refusal when the account changes, so a re-shared chat opens for the next account", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        backend.access.mockRejectedValueOnce(Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }));
        const { rerender } = await mountList();

        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await settle();

        expect(rowTexts()).toStrictEqual(["OneNo longer shared"]);

        session.userId = "someone-else";
        rerender(listTree());
        await settle();

        expect(rowTexts()).toStrictEqual(["OneOwner of oneCan edit"]);
        expect(screen.getByRole("status").textContent).toBe("");
    });

    it("forgets every refusal when the active organization changes", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([]));
        backend.organization.mockResolvedValue(done([shared("one", { title: "One" })]));
        backend.access.mockRejectedValueOnce(Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }));
        const { rerender } = await mountList();

        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await settle();

        expect(rowTexts()).toStrictEqual(["OneNo longer shared"]);

        session.organizationId = "org-2";
        rerender(listTree());
        await settle();

        expect(rowTexts()).toStrictEqual(["OneOwner of oneCan view"]);
    });

    it("narrows the rows by the dock's search, case-insensitively, by title, fallback title and owner", async () => {
        backend.invites.mockResolvedValue(
            done([
                invite("a", { owner: { name: "Ada Lovelace" }, title: "Quarterly plan" }),
                invite("b", { owner: { name: "Grace Hopper" }, title: "Compiler notes" }),
                invite("c", { owner: { name: "Alan Turing" } }),
            ]),
        );
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        const search = async (text: string) => {
            act(() => {
                useThreadListUIStore.getState().setSearchQuery(text);
            });
            await settle();

            return screen.queryAllByRole("listitem").map((item) => item.textContent);
        };

        expect(await search("QUARTERLY")).toStrictEqual(["Quarterly planAda LovelaceCan edit"]);
        expect(await search("hopper")).toStrictEqual(["Compiler notesGrace HopperCan edit"]);
        expect(await search("shared chat")).toStrictEqual(["Shared chatAlan TuringCan edit"]);
        expect(await search("nothing like it")).toStrictEqual([]);
        expect(screen.getByText("No shared chats match your search.").textContent).toBe("No shared chats match your search.");
        expect(await search("")).toHaveLength(3);
    });

    it("says so when the page cap was hit with more to read, and does not present the list as complete", async () => {
        let next = 0;

        backend.invites.mockImplementation(async () => {
            next += 1;

            return { continueCursor: `c${next}`, isDone: false, page: [invite(`t${next}`, { title: `Chat ${next}` })] };
        });
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        expect(backend.invites).toHaveBeenCalledTimes(MAX_SHARED_PAGES);
        expect(screen.getAllByRole("listitem")).toHaveLength(MAX_SHARED_PAGES);
        expect(screen.getByText("Not every shared chat is listed.").textContent).toBe("Not every shared chat is listed.");
    });

    it("says the list is cut off, not that nothing is shared, when a read stopped before it found a row", async () => {
        let next = 0;

        backend.invites.mockImplementation(async () => {
            next += 1;

            return { continueCursor: `c${next}`, isDone: false, page: [] };
        });
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        expect(screen.getByText("Not every shared chat is listed.").textContent).toBe("Not every shared chat is listed.");
        expect(screen.queryByText("Nothing has been shared with you yet.")).toBeNull();
    });

    it("shows no such note for a list that was read to its end", async () => {
        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        expect(screen.queryByText("Not every shared chat is listed.")).toBeNull();
    });

    it("keeps the rows it has when a later refresh fails, and shows the error panel only for a list never read", async () => {
        backend.invites.mockResolvedValueOnce(done([invite("one", { title: "One" })])).mockRejectedValue(new Error("down"));
        backend.organization.mockResolvedValue(done([]));
        await mountList();
        await settle(60_000);
        await settle(10);

        expect(backend.invites).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("alert")).toBeNull();
        expect(rowTexts()).toStrictEqual(["OneOwner of oneCan edit"]);
    });
    describe("focus after a refusal", () => {
        const refuseOne = async () => {
            backend.access.mockRejectedValueOnce(Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }));
            fireEvent.click(screen.getByRole("link", { name: ONE_LINK }));
            await settle();
        };
        // eslint-disable-next-line testing-library/no-node-access -- focus is the behaviour under test, and no query reads it
        const focused = () => document.activeElement;

        it("takes focus only for the refusal that just happened: a row that mounts again leaves focus alone", async () => {
            backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
            backend.organization.mockResolvedValue(done([]));
            await mountList();
            await refuseOne();

            expect(focused()).toBe(screen.getAllByRole("listitem")[0]);

            screen.getByRole("button", { name: "Outside" }).focus();
            act(() => {
                useThreadListUIStore.getState().setSearchQuery("no match at all");
            });
            await settle();
            act(() => {
                useThreadListUIStore.getState().setSearchQuery("");
            });
            await settle();

            expect(rowTexts()).toStrictEqual(["OneNo longer shared"]);
            expect(focused()).toBe(screen.getByRole("button", { name: "Outside" }));
        });

        it("hands focus to the nearest remaining row when a read drops the refused row", async () => {
            const refetch = deferred<ReturnType<typeof done>>();

            backend.invites
                .mockResolvedValueOnce(
                    done([invite("one", { lastActivityAt: NOW - HOUR, title: "One" }), invite("two", { lastActivityAt: NOW - 2 * HOUR, title: "Two" })]),
                )
                .mockImplementation(async () => await refetch.promise);
            backend.organization.mockResolvedValue(done([]));
            await mountList();
            await refuseOne();

            // The refused row holds focus while the read that will drop it is still on its way.
            expect(focused()).toBe(screen.getAllByRole("listitem")[0]);

            refetch.resolve(done([invite("two", { lastActivityAt: NOW - 2 * HOUR, title: "Two" })]));
            await settle();

            expect(rowTexts()).toStrictEqual(["TwoOwner of two2 hours agoCan edit"]);
            expect(focused()).toBe(screen.getByRole("link", { name: TWO_LINK }));
        });

        it("hands focus to the section bar when the refused row was the only one", async () => {
            const refetch = deferred<ReturnType<typeof done>>();

            backend.invites.mockResolvedValueOnce(done([invite("one", { title: "One" })])).mockImplementation(async () => await refetch.promise);
            backend.organization.mockResolvedValue(done([]));
            await mountList();
            await refuseOne();

            refetch.resolve(done([]));
            await settle();

            expect(screen.queryAllByRole("listitem")).toStrictEqual([]);
            expect(focused()).toBe(screen.getByRole("button", { name: "Mine" }));
        });

        it("hands focus on when a refresh drops the live row whose link holds it", async () => {
            const refetch = deferred<ReturnType<typeof done>>();

            backend.invites.mockResolvedValueOnce(done([invite("one", { title: "One" })])).mockImplementation(async () => await refetch.promise);
            backend.organization.mockResolvedValue(done([]));
            await mountList();
            screen.getByRole("link", { name: ONE_LINK }).focus();

            expect(focused()).toBe(screen.getByRole("link", { name: ONE_LINK }));

            // Not awaited: the call settles with the read it starts, on the fake clock below.
            invalidateSharedThreads(holder.client).catch(() => undefined);
            refetch.resolve(done([]));
            await settle();

            expect(screen.queryAllByRole("listitem")).toStrictEqual([]);
            expect(focused()).toBe(screen.getByRole("button", { name: "Mine" }));
        });

        it("leaves focus alone when the dropped live row's link did not hold it", async () => {
            const refetch = deferred<ReturnType<typeof done>>();

            backend.invites.mockResolvedValueOnce(done([invite("one", { title: "One" })])).mockImplementation(async () => await refetch.promise);
            backend.organization.mockResolvedValue(done([]));
            await mountList();
            screen.getByRole("button", { name: "Outside" }).focus();
            invalidateSharedThreads(holder.client).catch(() => undefined);
            refetch.resolve(done([]));
            await settle();

            expect(focused()).toBe(screen.getByRole("button", { name: "Outside" }));
        });

        it("hands focus to the New chat button when no row and no switch remain", async () => {
            const refetch = deferred<ReturnType<typeof done>>();

            backend.invites.mockResolvedValueOnce(done([invite("one", { title: "One" })])).mockImplementation(async () => await refetch.promise);
            backend.organization.mockResolvedValue(done([]));
            // The switch is gone too (the view fell back to Mine): only the dock's button is left to take focus.
            holder.hasSwitch = false;
            await mountList();
            await refuseOne();

            refetch.resolve(done([]));
            await settle();

            expect(screen.queryAllByRole("listitem")).toStrictEqual([]);
            // eslint-disable-next-line testing-library/no-node-access -- focus is the behaviour under test, and no query reads it
            expect(document.activeElement).toBe(screen.getByRole("button", { name: "New chat" }));
        });
    });
    it("runs the next account's own access check for the same chat, never joining the first account's pending one", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        const first = deferred<unknown>();

        backend.access
            .mockImplementationOnce(async () => await first.promise)
            .mockRejectedValue(Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }));
        const { rerender } = await mountList();

        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await settle();

        session.userId = "someone-else";
        rerender(listTree());
        await settle();
        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await settle();

        // The second account's check ran on its own and was refused for it.
        expect(backend.access).toHaveBeenCalledTimes(2);
        expect(rowTexts()).toStrictEqual(["OneNo longer shared"]);

        // The first account's check answers late, and decides nothing for the second.
        first.resolve({});
        await settle();

        expect(calls.open).not.toHaveBeenCalled();
        expect(rowTexts()).toStrictEqual(["OneNo longer shared"]);
    });

    it("drops a probe started in an organization once the person has been to another and back", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        const access = deferred<unknown>();

        backend.access.mockImplementation(async () => await access.promise);
        const { rerender } = await mountList();

        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await settle();
        session.organizationId = "org-2";
        rerender(listTree());
        await settle();
        session.organizationId = "org-1";
        rerender(listTree());
        await settle();
        access.resolve({});
        await settle();

        expect(calls.open).not.toHaveBeenCalled();
    });

    describe("a probe that answers late", () => {
        const slowOpen = async () => {
            const access = deferred<unknown>();

            backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
            backend.organization.mockResolvedValue(done([]));
            backend.access.mockImplementation(async () => await access.promise);
            const view = await mountList();

            fireEvent.click(screen.getByRole("link", { name: ONE_LINK }));
            await settle();

            return { access, view };
        };

        it("opens the chat when the person is still where they pressed", async () => {
            const { access } = await slowOpen();

            access.resolve({});
            await settle();

            expect(calls.open.mock.calls).toStrictEqual([[{ params: { threadId: "one" }, search: {}, to: "/chat/$threadId" }]]);
        });

        it("does not pull the person to the chat when they have gone to another one meanwhile", async () => {
            const { access } = await slowOpen();

            router.href = "/chat/another";
            access.resolve({});
            await settle();

            expect(calls.open).not.toHaveBeenCalled();
        });

        it("does not pull the person to the chat after any navigation, even one back to where they were", async () => {
            const { access } = await slowOpen();

            for (const handler of router.handlers) {
                handler();
            }

            access.resolve({});
            await settle();

            expect(calls.open).not.toHaveBeenCalled();
        });

        it("clears the row's busy state when a navigation ends its open, though the list stays mounted", async () => {
            await slowOpen();

            expect(screen.getByRole("link", { name: ONE_LINK }).getAttribute("aria-busy")).toBe("true");

            act(() => {
                for (const handler of router.handlers) {
                    handler();
                }
            });

            expect(screen.getByRole("link", { name: ONE_LINK }).getAttribute("aria-busy")).toBe("false");
        });

        it("keeps a newer click's busy state when an older probe answers", async () => {
            const user = person();

            const first = deferred<unknown>();
            const second = deferred<unknown>();

            backend.invites.mockResolvedValue(done([invite("one", { title: "One" }), invite("two", { title: "Two" })]));
            backend.organization.mockResolvedValue(done([]));
            backend.access.mockImplementation(async ({ threadId }: { threadId: string }) => await (threadId === "one" ? first : second).promise);
            await mountList();

            await user.click(screen.getByRole("link", { name: ONE_LINK }));
            await user.click(screen.getByRole("link", { name: TWO_LINK }));
            await settle();
            first.resolve({});
            await settle();

            expect(screen.getByRole("link", { name: TWO_LINK }).getAttribute("aria-busy")).toBe("true");
        });

        it("does not open the chat once the list is gone", async () => {
            const { access, view } = await slowOpen();

            view.unmount();
            access.resolve({});
            await settle();

            expect(calls.open).not.toHaveBeenCalled();
        });
    });

    it("still says a refusal when the list is gone before the announcement's gap is over", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        backend.access.mockRejectedValue(Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }));
        const { rerender } = await mountList();

        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await settle();

        // The view falls back to Mine: the list leaves, the status region stays.
        holder.hasList = false;
        rerender(listTree());
        await settle(100);

        expect(screen.getByRole("status").textContent).toBe("One: no longer shared with you.");
    });

    it("says nothing for a refusal whose announcement was waiting when the account changed", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        backend.access.mockRejectedValue(Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }));
        const { rerender } = await mountList();

        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await settle();
        session.userId = "someone-else";
        rerender(listTree());
        await settle(200);

        expect(screen.getByRole("status").textContent).toBe("");
    });

    it("moves no focus for a refusal that arrives while a search hides the row, and none when the row comes back", async () => {
        const user = person();

        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        const access = deferred<unknown>();

        backend.access.mockImplementation(async () => await access.promise);
        await mountList();

        await user.click(screen.getByRole("link", { name: ONE_LINK }));
        await settle();
        screen.getByRole("button", { name: "Outside" }).focus();
        act(() => {
            useThreadListUIStore.getState().setSearchQuery("no match at all");
        });
        await settle();
        access.reject(Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }));
        await settle();
        act(() => {
            useThreadListUIStore.getState().setSearchQuery("");
        });
        await settle();

        expect(rowTexts()).toStrictEqual(["OneNo longer shared"]);
        // eslint-disable-next-line testing-library/no-node-access -- focus is the behaviour under test, and no query reads it
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Outside" }));
    });
});

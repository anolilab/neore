// @vitest-environment jsdom

/**
 * The Shared list merges the invite list and the organization list into one row per chat, follows each list's cursor to its end,
 * reads both again every minute while it is on screen, and opens a row only while the backend still admits the caller.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const HOUR = 60 * 60 * 1000;

const backend = vi.hoisted(() => {
    return { access: vi.fn(), invites: vi.fn(), organization: vi.fn() };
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
            return { data: { id: "org-1" } };
        },
        useAuthSession: () => {
            return { data: { user: { id: "me" } } };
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
                        getThreadAccess: {
                            queryOptions: (args: { threadId: string }) => {
                                return {
                                    queryFn: async () => await backend.access(args),
                                    queryKey: ["access", args.threadId],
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

const { default: SharedThreadList } = await import("./shared-thread-list");

const row = (threadId: string, extra: Record<string, unknown> = {}) => {
    return { owner: { name: `Owner of ${threadId}` }, ownerId: `owner-${threadId}`, threadId, ...extra };
};
const invite = (threadId: string, extra: Record<string, unknown> = {}) => row(threadId, { permission: "write", via: "invite", ...extra });
const shared = (threadId: string, extra: Record<string, unknown> = {}) => row(threadId, { permission: "read", via: "organization", ...extra });
const done = (page: unknown[]) => {
    return { continueCursor: null, isDone: true, page };
};

const renderList = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    return render(
        <QueryClientProvider client={client}>
            <SharedThreadList />
        </QueryClientProvider>,
    );
};

/** What each row says, top to bottom: title, owner, time and badge, run together. */
const rowTexts = (): (string | null)[] => screen.getAllByRole("listitem").map((item) => item.textContent);
const ONE_LINK = /One/u;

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

beforeEach(() => {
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
        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        fireEvent.click(screen.getByRole("link", { name: ONE_LINK }));
        await settle();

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

    it("keeps the row on another failure and says the chat could not be opened", async () => {
        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        backend.access.mockRejectedValue(new Error("network"));
        await mountList();

        fireEvent.click(screen.getByRole("link", { name: ONE_LINK }));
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
        backend.invites.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        await mountList();

        expect(screen.getByRole("alert").textContent).toBe("Could not load the shared chats.Try again");

        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await settle();

        expect(rowTexts()).toStrictEqual(["OneOwner of oneCan edit"]);
    });
});

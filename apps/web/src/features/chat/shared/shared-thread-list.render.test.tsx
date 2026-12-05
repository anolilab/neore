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

beforeEach(() => {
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
        renderList();

        await screen.findByRole("list", { name: "Shared chats" });

        expect(rowTexts()).toStrictEqual([
            "RecentOwner of recent2 hours agoCan view",
            "Both, by inviteOwner of both3 hours agoCan edit",
            "Shared chatOwner of untitled5 hours agoCan view",
            "No activity yetOwner of untimedCan edit",
        ]);
        expect(screen.queryByText("Both, by organization")).toBeNull();
        expect(screen.getByText("2 hours ago")).toBeTruthy();
        expect(screen.getByText("3 hours ago")).toBeTruthy();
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
        renderList();

        await screen.findByRole("list", { name: "Shared chats" });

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
        renderList();

        await screen.findByRole("list", { name: "Shared chats" });

        expect(rowTexts()).toStrictEqual(["OneOwner of oneCan edit", "TwoOwner of twoCan edit"]);
        expect(backend.invites.mock.calls.map(([args]) => args.cursor)).toStrictEqual([null, "c1", "c2"]);
    });

    it("reads both lists again every minute while it is on screen", async () => {
        vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
        vi.setSystemTime(NOW);
        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        renderList();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(backend.invites).toHaveBeenCalledTimes(1);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(59_999);
        });

        expect(backend.invites).toHaveBeenCalledTimes(1);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1);
        });

        expect(backend.invites).toHaveBeenCalledTimes(2);
        expect(backend.organization).toHaveBeenCalledTimes(2);
    });

    it("routes the chat to its owner's shard and opens it once the backend admits the caller", async () => {
        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        renderList();

        fireEvent.click(await screen.findByRole("link", { name: ONE_LINK }));
        await vi.waitFor(() => expect(calls.open).toHaveBeenCalledTimes(1));

        expect(calls.register).toHaveBeenCalledWith("one", "owner-one");
        expect(calls.register.mock.invocationCallOrder[0]).toBeLessThan(calls.open.mock.invocationCallOrder[0] ?? 0);
        expect(calls.open).toHaveBeenCalledWith({ params: { threadId: "one" }, search: {}, to: "/chat/$threadId" });
    });

    it("leaves a Ctrl, Cmd or middle click to the browser, as a Mine row's link does, and still routes the chat to its shard", async () => {
        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        renderList();

        const link = await screen.findByRole("link", { name: ONE_LINK });

        // `fireEvent` answers false when the click's default was prevented.
        expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
        expect(fireEvent.click(link, { metaKey: true })).toBe(true);
        expect(fireEvent.click(link, { button: 1 })).toBe(true);
        expect(calls.register).toHaveBeenCalledTimes(3);
        expect(backend.access).not.toHaveBeenCalled();
        expect(calls.open).not.toHaveBeenCalled();
    });

    it("turns a refused row into 'No longer shared' and reads both lists again", async () => {
        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        backend.access.mockRejectedValue(Object.assign(new Error("Access denied"), { code: "FORBIDDEN" }));
        renderList();

        fireEvent.click(await screen.findByRole("link", { name: ONE_LINK }));

        await screen.findByText("No longer shared");

        expect(screen.queryByRole("link", { name: ONE_LINK })).toBeNull();
        expect(calls.open).not.toHaveBeenCalled();
        expect(calls.toastError).toHaveBeenCalledWith("This chat is no longer shared with you.");
        await vi.waitFor(() => expect(backend.invites).toHaveBeenCalledTimes(2));
        expect(backend.organization).toHaveBeenCalledTimes(2);
    });

    it("keeps the row on another failure and says the chat could not be opened", async () => {
        backend.invites.mockResolvedValue(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        backend.access.mockRejectedValue(new Error("network"));
        renderList();

        fireEvent.click(await screen.findByRole("link", { name: ONE_LINK }));
        await vi.waitFor(() => expect(calls.toastError).toHaveBeenCalledWith("Could not open the chat. Try again."));

        expect(screen.getByRole("link", { name: ONE_LINK })).toBeTruthy();
        expect(screen.queryByText("No longer shared")).toBeNull();
    });

    it("says so when nothing is shared, and offers a retry when a list fails", async () => {
        backend.invites.mockResolvedValueOnce(done([]));
        backend.organization.mockResolvedValueOnce(done([]));
        const { unmount } = renderList();

        await screen.findByText("Nothing has been shared with you yet.");
        unmount();

        backend.invites.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(done([invite("one", { title: "One" })]));
        backend.organization.mockResolvedValue(done([]));
        renderList();

        await screen.findByText("Could not load the shared chats.");
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));

        expect(await screen.findByRole("link", { name: ONE_LINK })).toBeTruthy();
    });
});

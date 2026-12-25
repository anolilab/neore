// @vitest-environment jsdom

/**
 * The Shared view stays reachable while the lists load and once either list has a row, and never otherwise: a saved "Shared" choice
 * is not honoured when nothing is shared. The choice is saved per account, the lists are keyed by account and organization, and the
 * header's read reaches the network on a focus only once it is a minute old.
 */
import { CancelledError, focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const MINUTE = 60_000;

const backend = vi.hoisted(() => {
    return { invites: vi.fn(), organization: vi.fn() };
});
const session = vi.hoisted(() => {
    return { organizationId: "org-1" as string | null, userId: "me" };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthActiveOrganization: () => {
            return { data: session.organizationId === null ? null : { id: session.organizationId } };
        },
        useAuthSession: () => {
            return { data: { user: { id: session.userId } } };
        },
    };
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
                        listOrganizationSharedThreads: list(backend.organization, "organization"),
                        listThreadsSharedWithMe: list(backend.invites, "invites"),
                    },
                },
            };
        },
    };
});

const { useUIStateStore } = await import("@/features/layout/stores/ui-state-store");
const { invalidateSharedThreads, useSharedThreads, useSharedView } = await import("./use-shared-threads");

const row = (via: "invite" | "organization", threadId = "t") => {
    return { owner: { name: "Owner" }, ownerId: "o", permission: "read", threadId, via };
};
const page = (rows: unknown[]) => {
    return { continueCursor: null as string | null, isDone: true as boolean, page: rows };
};

const current = { client: new QueryClient() };
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={current.client}>{children}</QueryClientProvider>;
const mountView = () =>
    renderHook(
        () => {
            return { ...useSharedView(), read: useSharedThreads() };
        },
        { wrapper },
    );

const settle = async (ms = 0) => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    current.client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    session.organizationId = "org-1";
    session.userId = "me";
});

afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    backend.invites.mockReset();
    backend.organization.mockReset();
    useUIStateStore.getState().setUserPreferences({ sharedViewUsers: undefined });
});

describe("useSharedView", () => {
    it("shows the switch while the lists load, and hides it once both are empty, whatever was saved", async () => {
        useUIStateStore.getState().setUserPreferences({ sharedViewUsers: { me: true } });
        backend.invites.mockResolvedValue(page([]));
        backend.organization.mockResolvedValue(page([]));
        const { result } = mountView();

        expect([result.current.isOffered, result.current.isShared]).toStrictEqual([true, true]);

        await settle();

        expect([result.current.isOffered, result.current.isShared]).toStrictEqual([false, false]);
    });

    it.each([["invite"], ["organization"]] as const)("shows the switch when only the %s list has a row", async (via) => {
        backend.invites.mockResolvedValue(page(via === "invite" ? [row("invite")] : []));
        backend.organization.mockResolvedValue(page(via === "organization" ? [row("organization")] : []));
        const { result } = mountView();

        // Nothing is offered before a read has found a row.
        expect([result.current.isOffered, result.current.count]).toStrictEqual([false, 0]);

        await settle();

        expect([result.current.isOffered, result.current.isShared]).toStrictEqual([true, false]);
        expect(result.current.count).toBe(1);
    });

    it("saves the choice per account: a second account starts on Mine and never changes the first's", async () => {
        backend.invites.mockResolvedValue(page([row("invite")]));
        backend.organization.mockResolvedValue(page([]));
        const { rerender, result } = mountView();

        await settle();
        act(() => result.current.setShared(true));

        expect(useUIStateStore.getState().preferences.sharedViewUsers).toStrictEqual({ me: true });
        expect(result.current.isShared).toBe(true);

        session.userId = "someone-else";
        rerender();
        await settle();

        expect(result.current.isShared).toBe(false);

        act(() => result.current.setShared(true));

        expect(useUIStateStore.getState().preferences.sharedViewUsers).toStrictEqual({ me: true, "someone-else": true });

        act(() => result.current.setShared(false));

        expect(useUIStateStore.getState().preferences.sharedViewUsers).toStrictEqual({ me: true });
    });

    it("keys the lists by organization: a switch reads again and never shows the other organization's rows", async () => {
        backend.invites.mockResolvedValue(page([]));
        backend.organization.mockImplementation(async () => page([row("organization", session.organizationId === "org-1" ? "first" : "second")]));
        const { rerender, result } = mountView();

        await settle();

        expect(result.current.read.data?.rows.map((shared) => shared.threadId)).toStrictEqual(["first"]);

        session.organizationId = "org-2";
        rerender();

        expect(result.current.read.data).toBeUndefined();

        await settle();

        expect(result.current.read.data?.rows.map((shared) => shared.threadId)).toStrictEqual(["second"]);
        expect(backend.organization).toHaveBeenCalledTimes(2);
    });

    it("reads again on a focus only once the header's read is a minute old", async () => {
        backend.invites.mockResolvedValue(page([]));
        backend.organization.mockResolvedValue(page([]));
        mountView();
        await settle();

        expect(backend.invites).toHaveBeenCalledTimes(1);

        await settle(MINUTE - 1);
        act(() => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
        });
        await settle();

        expect(backend.invites).toHaveBeenCalledTimes(1);

        await settle(1);
        act(() => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
        });
        await settle();

        expect(backend.invites).toHaveBeenCalledTimes(2);
    });
    it("never hands one account's page, still in flight, to the next account that signs in", async () => {
        const first = {} as { promise: Promise<ReturnType<typeof page>>; resolve: (answer: ReturnType<typeof page>) => void };

        first.promise = new Promise((resolve) => {
            first.resolve = resolve;
        });

        backend.invites.mockImplementationOnce(async () => await first.promise).mockResolvedValue(page([row("invite", "second-account")]));
        backend.organization.mockResolvedValue(page([]));
        const { rerender, result } = mountView();

        await settle();

        session.userId = "someone-else";
        rerender();
        await settle();

        expect(result.current.read.data?.rows.map((shared) => shared.threadId)).toStrictEqual(["second-account"]);

        // The first account's page lands late: the second account's list does not change.
        first.resolve(page([row("invite", "first-account")]));
        await settle();

        expect(result.current.read.data?.rows.map((shared) => shared.threadId)).toStrictEqual(["second-account"]);
        expect(backend.invites).toHaveBeenCalledTimes(2);
    });

    it("keeps Shared reachable when a read failed with nothing in hand, so its error panel can be reached", async () => {
        useUIStateStore.getState().setUserPreferences({ sharedViewUsers: { me: true } });
        backend.invites.mockRejectedValue(new Error("down"));
        backend.organization.mockResolvedValue(page([]));
        const { result } = mountView();

        await settle();

        expect([result.current.read.isError, result.current.isOffered, result.current.isShared]).toStrictEqual([true, true, true]);

        // Left, it is not offered again until a read finds something.
        act(() => result.current.setShared(false));
        expect(result.current.isOffered).toBe(false);
    });

    it("keeps Shared reachable when the read was cut off before it found a row", async () => {
        let next = 0;

        backend.invites.mockImplementation(async () => {
            next += 1;

            return { continueCursor: `c${next}`, isDone: false, page: [] };
        });
        backend.organization.mockResolvedValue(page([]));
        const { result } = mountView();

        await settle();

        expect([result.current.read.data?.incomplete, result.current.read.data?.rows.length, result.current.isOffered]).toStrictEqual([true, 0, true]);
    });

    it("keeps nothing of the new organization under the old one's key when the person switches between two pages", async () => {
        const firstPage = {} as { release: (answer: ReturnType<typeof page>) => void };

        const held = new Promise<ReturnType<typeof page>>((resolve) => {
            firstPage.release = resolve;
        });

        backend.invites.mockResolvedValue(page([]));
        // The server answers for the organization the session has when the call arrives.
        backend.organization
            .mockImplementationOnce(async () => await held)
            .mockImplementation(async () => page([row("organization", `of-${session.organizationId}`)]));
        const { rerender, result } = mountView();

        await settle();
        session.organizationId = "org-2";
        rerender();
        // The first page is answered after the switch, and it carries a cursor: a second page would be asked for under org-1's key.
        firstPage.release({ continueCursor: "c1", isDone: false, page: [row("organization", "page-one")] });
        await settle();

        const keptUnderFirst = current.client
            .getQueriesData({ queryKey: ["organization"] })
            .filter(([key, data]) => key.includes("org-1") && data !== undefined);

        expect(keptUnderFirst).toStrictEqual([]);
        expect(result.current.read.data?.rows.map((shared) => shared.threadId)).toStrictEqual(["of-org-2"]);
        expect(backend.organization).toHaveBeenCalledTimes(2);
    });

    it("treats a switch away and back (A, B, A) as a change for a read still on its way", async () => {
        const firstPage = {} as { release: (answer: ReturnType<typeof page>) => void };

        const held = new Promise<ReturnType<typeof page>>((resolve) => {
            firstPage.release = resolve;
        });

        backend.invites.mockResolvedValue(page([]));
        backend.organization.mockImplementationOnce(async () => await held).mockImplementation(async () => page([row("organization", "of-the-read-after")]));
        const { rerender, result } = mountView();

        await settle();
        session.organizationId = "org-2";
        rerender();
        session.organizationId = "org-1";
        rerender();
        // The first read's page 1 lands with the organization back at org-1: it is still a read from before two switches.
        firstPage.release({ continueCursor: "c1", isDone: false, page: [row("organization", "page-one")] });
        await settle();

        // Page 2 of that read was never asked for; the read that began after the switches is the one that answers.
        expect(backend.organization.mock.calls.map(([args]) => args.cursor)).not.toContain("c1");
        expect(result.current.read.data?.rows.map((shared) => shared.threadId)).toStrictEqual(["of-the-read-after"]);
    });

    it("makes the read after a change ask for fresh pages, never joining a page request that began before it", async () => {
        const firstPage = {} as { release: (answer: ReturnType<typeof page>) => void };

        const held = new Promise<ReturnType<typeof page>>((resolve) => {
            firstPage.release = resolve;
        });

        backend.invites.mockImplementationOnce(async () => await held).mockResolvedValue(page([row("invite", "after-the-change")]));
        backend.organization.mockResolvedValue(page([]));
        const { result } = mountView();

        await settle();
        expect(backend.invites).toHaveBeenCalledTimes(1);

        // A share is made while the first page is still out: the read that follows must ask again.
        // Not awaited: the call settles with the read it starts, on the fake clock below.
        invalidateSharedThreads(current.client).catch(() => undefined);
        await settle();
        await settle();

        expect(backend.invites).toHaveBeenCalledTimes(2);
        expect(result.current.read.data?.rows.map((shared) => shared.threadId)).toStrictEqual(["after-the-change"]);

        firstPage.release(page([row("invite", "before-the-change")]));
        await settle();

        expect(result.current.read.data?.rows.map((shared) => shared.threadId)).toStrictEqual(["after-the-change"]);
    });

    it("keeps nothing of the new account under the old account's key when the account changes between two invite pages", async () => {
        const firstPage = {} as { release: (answer: ReturnType<typeof page>) => void };

        const held = new Promise<ReturnType<typeof page>>((resolve) => {
            firstPage.release = resolve;
        });

        backend.organization.mockResolvedValue(page([]));
        // The server answers for the account the call arrives as.
        backend.invites.mockImplementationOnce(async () => await held).mockImplementation(async () => page([row("invite", `of-${session.userId}`)]));
        const { rerender, result } = mountView();

        await settle();
        session.userId = "someone-else";
        rerender();
        firstPage.release({ continueCursor: "c1", isDone: false, page: [row("invite", "page-one")] });
        await settle();

        const keptUnderFirst = current.client.getQueriesData({ queryKey: ["invites"] }).filter(([key, data]) => key.includes("me") && data !== undefined);

        expect(keptUnderFirst).toStrictEqual([]);
        expect(backend.invites.mock.calls.map(([args]) => args.cursor)).not.toContain("c1");
        expect(result.current.read.data?.rows.map((shared) => shared.threadId)).toStrictEqual(["of-someone-else"]);
    });

    it("asks for nothing when its read begins after the context it was made for has gone", async () => {
        backend.invites.mockResolvedValue(page([row("invite", "first")]));
        backend.organization.mockResolvedValue(page([row("organization", "first-org")]));
        const { rerender } = mountView();

        await settle();

        // The read function of the first context (a paused or late call of it), taken from the cache before the switch.
        const first = current.client.getQueryCache().find({ queryKey: ["shared-threads", "me", "org-1"] });
        const oldRead = first?.options.queryFn as () => Promise<unknown>;

        session.userId = "someone-else";
        session.organizationId = "org-2";
        rerender();
        await settle();
        backend.invites.mockClear();
        backend.organization.mockClear();

        await expect(oldRead()).rejects.toBeInstanceOf(CancelledError);
        expect(backend.invites).not.toHaveBeenCalled();
        expect(backend.organization).not.toHaveBeenCalled();
    });
});

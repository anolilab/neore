// @vitest-environment jsdom

/**
 * The Mine / Shared switch shows while the lists load and once either list has a row, and never otherwise: a saved "Shared" choice
 * is not honoured when nothing is shared, so an empty Shared view is never the default.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => {
    return { invites: vi.fn(), organization: vi.fn() };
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
const { useSharedThreads, useSharedView } = await import("./use-shared-threads");

const row = (via: "invite" | "organization") => {
    return { owner: { name: "Owner" }, ownerId: "o", permission: "read", threadId: "t", via };
};
const page = (rows: unknown[]) => {
    return { continueCursor: null, isDone: true, page: rows };
};

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

afterEach(() => {
    vi.clearAllMocks();
    useUIStateStore.getState().setUserPreferences({ sharedViewUsers: undefined });
});

describe("useSharedView", () => {
    it("shows the switch while the lists load, and hides it once both are empty, whatever was saved", async () => {
        useUIStateStore.getState().setUserPreferences({ sharedViewUsers: { me: true } });
        backend.invites.mockResolvedValue(page([]));
        backend.organization.mockResolvedValue(page([]));
        const { result } = renderHook(
            () => {
                return { ...useSharedView(), read: useSharedThreads() };
            },
            { wrapper },
        );

        expect(result.current).toMatchObject({ canShow: true, isShared: true });

        await waitFor(() => expect(result.current.read.isSuccess).toBe(true));

        expect(result.current.canShow).toBe(false);
        expect(result.current.isShared).toBe(false);
    });

    it.each([["invite"], ["organization"]] as const)("shows the switch when only the %s list has a row", async (via) => {
        backend.invites.mockResolvedValue(page(via === "invite" ? [row("invite")] : []));
        backend.organization.mockResolvedValue(page(via === "organization" ? [row("organization")] : []));
        const { result } = renderHook(
            () => {
                return { ...useSharedView(), read: useSharedThreads() };
            },
            { wrapper },
        );

        await waitFor(() => expect(result.current.read.isSuccess).toBe(true));

        expect(result.current.canShow).toBe(true);
        expect(result.current.isShared).toBe(false);
    });
});

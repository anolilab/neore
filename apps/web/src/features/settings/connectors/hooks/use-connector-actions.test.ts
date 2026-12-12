import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { announceDevelopGrantEnd, endDevelopGrant, order, removeQueries, state } = vi.hoisted(() => {
    const calls: string[] = [];

    return {
        state: { cached: [] as unknown[], owner: undefined as string | undefined, user: "user" },
        announceDevelopGrantEnd: vi.fn(),
        endDevelopGrant: vi.fn(() => {
            calls.push("endDevelopGrant");
        }),
        order: calls,
        removeQueries: vi.fn(() => {
            calls.push("removeQueries");
        }),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});
vi.mock("@neore/backend/api", () => {
    return { api: { connectors: { oauth: { startConnectorOAuth: "start" }, user_connectors: { disconnectConnector: "disconnect" } } } };
});
vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: vi.fn() } };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: (options: { mutationFn: () => Promise<unknown> }) => {
            return { isPending: false, mutateAsync: options.mutationFn, variables: undefined };
        },
        useQueryClient: () => {
            return {
                getQueriesData: (filter: { queryKey: unknown[] }) => (state.cached as [unknown[], unknown][]).filter(([key]) => key[1] === filter.queryKey[1]),
                invalidateQueries: vi.fn(async () => {}),
                removeQueries,
            };
        },
    };
});
vi.mock("@/features/develop/lib/use-develop", () => {
    return { announceDevelopGrantEnd, DEVELOP_QUERY_ROOT: "develop", endDevelopGrant, useDevelopUser: () => state.user };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { connectors: { user_connectors: { listConnectorCatalog: { queryKey: () => ["catalog"] } } } };
        },
        useLunoraActionOptions: () => {
            return {
                mutationFn: async () => {
                    return { ownerId: state.owner, revoked: true };
                },
            };
        },
    };
});

const { default: useConnectorActions } = await import("./use-connector-actions");

describe("useConnectorActions: disconnect", () => {
    beforeEach(() => {
        order.length = 0;
        endDevelopGrant.mockClear();
        announceDevelopGrantEnd.mockClear();
        removeQueries.mockClear();
        state.user = "user";
        state.owner = undefined;
        state.cached = [[["develop", "user", "host"], { host: { connectorSlug: "github" } }]];
    });

    it("ends the Develop grant, so mounted lists drop what they kept, before it purges the cache", async () => {
        const { result } = renderHook(() => useConnectorActions());

        await result.current.disconnect("connector-1");

        expect(order).toStrictEqual(["endDevelopGrant", "removeQueries"]);
    });

    it("ends the Develop grant when the connector that is disconnected is the one Develop reads from", async () => {
        const { result } = renderHook(() => useConnectorActions());

        await result.current.disconnect("connector-1", "github");

        expect(endDevelopGrant).toHaveBeenCalledTimes(1);
        expect(removeQueries).toHaveBeenCalledTimes(1);
    });

    it("ends the Develop grant when the cached host read has no answer to name its connector", async () => {
        state.cached = [[["develop", "user", "host"], undefined]];

        const { result } = renderHook(() => useConnectorActions());

        await result.current.disconnect("connector-2", "slack");

        expect(endDevelopGrant).toHaveBeenCalledTimes(1);
        expect(removeQueries).toHaveBeenCalledTimes(1);
    });

    it("looks only at the host the asking account has read, not another account's, to tell whether the connector backs Develop", async () => {
        state.cached = [
            [["develop", "user", "host"], { host: { connectorSlug: "github" } }],
            [["develop", "other", "host"], { host: { connectorSlug: "slack" } }],
        ];

        const { result } = renderHook(() => useConnectorActions());

        await result.current.disconnect("connector-2", "slack");

        expect(endDevelopGrant).not.toHaveBeenCalled();
        expect(removeQueries).not.toHaveBeenCalled();
    });

    it("leaves what Develop keeps on screen alone when another provider's connector is disconnected", async () => {
        const { result } = renderHook(() => useConnectorActions());

        await result.current.disconnect("connector-2", "slack");

        expect(endDevelopGrant).not.toHaveBeenCalled();
        expect(removeQueries).not.toHaveBeenCalled();
    });

    it("purges only the account that asked, and leaves the grant alone, when another account is signed in by the time the disconnect ends", async () => {
        const { rerender, result } = renderHook(() => useConnectorActions());
        const pending = result.current.disconnect("connector-1", "github");

        state.user = "other";
        rerender();
        await pending;

        expect(endDevelopGrant).not.toHaveBeenCalled();
        expect(removeQueries).toHaveBeenCalledWith({ queryKey: ["develop", "user"] });
    });

    it("still tells the other tabs the grant ended when another account is on screen by the time the disconnect ends", async () => {
        const { rerender, result } = renderHook(() => useConnectorActions());
        const pending = result.current.disconnect("connector-1", "github");

        state.user = "other";
        rerender();
        await pending;

        expect(announceDevelopGrantEnd).toHaveBeenCalledWith(["user"]);
    });

    it("purges the account Lunora authenticated the disconnect under when the session read is still pending", async () => {
        state.user = undefined as unknown as string;
        state.owner = "owner";

        const { result } = renderHook(() => useConnectorActions());

        await result.current.disconnect("connector-1", "github");

        expect(removeQueries).toHaveBeenCalledWith({ queryKey: ["develop", "owner"] });
    });

    it("purges both the session's account and the owner's when they differ", async () => {
        state.owner = "owner";

        const { result } = renderHook(() => useConnectorActions());

        await result.current.disconnect("connector-1", "github");

        expect(removeQueries).toHaveBeenCalledWith({ queryKey: ["develop", "user"] });
        expect(removeQueries).toHaveBeenCalledWith({ queryKey: ["develop", "owner"] });
    });
});

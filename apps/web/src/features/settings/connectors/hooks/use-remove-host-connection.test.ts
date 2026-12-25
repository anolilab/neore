import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { endDevelopGrant, removeQueries, state } = vi.hoisted(() => {
    return {
        endDevelopGrant: vi.fn(),
        removeQueries: vi.fn(),
        state: { answer: async (): Promise<unknown> => await { ownerId: "ada", removed: true }, user: "ada" as string | undefined },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { isPending: false, mutateAsync: async () => await state.answer() };
        },
        useQueryClient: () => {
            return { removeQueries };
        },
    };
});
vi.mock("@/features/develop/lib/use-develop", () => {
    return { DEVELOP_QUERY_ROOT: "develop", endDevelopGrant, useDevelopUser: () => state.user };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { source_control: { host_connections: { removeHostConnection: { mutationOptions: vi.fn() } } } };
        },
    };
});

const { default: useRemoveHostConnection } = await import("./use-remove-host-connection");

describe(useRemoveHostConnection, () => {
    beforeEach(() => {
        endDevelopGrant.mockClear();
        removeQueries.mockClear();
        state.user = "ada";
        state.answer = async () => await { ownerId: "ada", removed: true };
    });

    it("drops what Develop read for the account in every tab, also when another device had removed the server already", async () => {
        const { result } = renderHook(() => useRemoveHostConnection());

        state.answer = async () => await { ownerId: "ada", removed: false };
        await result.current.remove("connection-1");

        // Ending the grant is what tells the other tabs.
        expect(endDevelopGrant).toHaveBeenCalledExactlyOnceWith(["ada"]);
        expect(removeQueries).toHaveBeenCalledExactlyOnceWith({ queryKey: ["develop", "ada"] });
    });

    it("drops the reads of the account the server removed it for, whatever the session names", async () => {
        state.user = undefined;

        const { result } = renderHook(() => useRemoveHostConnection());

        await result.current.remove("connection-1");

        expect(endDevelopGrant).toHaveBeenCalledExactlyOnceWith(["ada"]);
    });

    it("tells its caller that the server was not removed, and drops nothing", async () => {
        const { result } = renderHook(() => useRemoveHostConnection());

        state.answer = async () => {
            throw new Error("offline");
        };

        await expect(result.current.remove("connection-1")).rejects.toThrow("offline");
        expect(endDevelopGrant).not.toHaveBeenCalled();
    });
});

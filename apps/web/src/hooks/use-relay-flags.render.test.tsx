/**
 * The two relay rollouts as the server answers them: held for the account, off until known, never another account's answer, and an earlier answer kept
 * through a later read that fails. The PostHog browser client is not involved.
 */
import { createLunoraActionQueryOptions } from "@neore/client-runtime";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useRelayFlag, useRelayFlags } from "./use-relay-flags";

const harness = vi.hoisted(() => {
    return {
        action: undefined as unknown as ReturnType<typeof vi.fn>,
        auth: { isAuthenticated: true, isLoading: false },
        client: undefined as unknown as QueryClient,
        session: { data: { user: { id: "alice" } } as { user: { id: string } } | null, isPending: false },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return { useAuthSession: () => harness.session };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        createLunoraActionQueryOptions,
        useLunora: () => {
            return { action: harness.action };
        },
        useLunoraAuth: () => harness.auth,
    };
});

const ON = { agentSignInRelay: true, connectorSignInCard: false };
const OFF = { agentSignInRelay: false, connectorSignInCard: false };

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={harness.client}>{children}</QueryClientProvider>;

beforeEach(() => {
    harness.client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    harness.action = vi.fn(async () => ON);
    harness.auth = { isAuthenticated: true, isLoading: false };
    harness.session = { data: { user: { id: "alice" } }, isPending: false };
});

describe("useRelayFlags", () => {
    it("says it is checking, with every flag off, until the server has answered, then gives the answer", async () => {
        const { result } = renderHook(() => useRelayFlags(), { wrapper });

        expect(result.current).toStrictEqual({ flags: OFF, isChecking: true });

        await waitFor(() => {
            expect(result.current).toStrictEqual({ flags: ON, isChecking: false });
        });
        expect(harness.action).toHaveBeenCalledTimes(1);
        expect(harness.action.mock.calls[0]?.[1]).toStrictEqual({});
    });

    it("reads a flag the server says is off as off", async () => {
        harness.action = vi.fn(async () => OFF);

        const { result } = renderHook(() => useRelayFlag("agentSignInRelay"), { wrapper });

        await waitFor(() => {
            expect(result.current).toStrictEqual({ isChecking: false, isOn: false });
        });
    });

    it("answers each flag by its own name", async () => {
        harness.action = vi.fn(async () => {
            return { agentSignInRelay: false, connectorSignInCard: true };
        });

        const { result: agent } = renderHook(() => useRelayFlag("agentSignInRelay"), { wrapper });
        const { result: connector } = renderHook(() => useRelayFlag("connectorSignInCard"), { wrapper });

        await waitFor(() => {
            expect(connector.current).toStrictEqual({ isChecking: false, isOn: true });
        });
        expect(agent.current).toStrictEqual({ isChecking: false, isOn: false });
        // One read serves every reader of the account.
        expect(harness.action).toHaveBeenCalledTimes(1);
    });

    it("reads a first read that fails as off, and stops saying it is checking", async () => {
        harness.action = vi.fn(async () => {
            throw new Error("offline");
        });

        const { result } = renderHook(() => useRelayFlags(), { wrapper });

        await waitFor(() => {
            expect(result.current).toStrictEqual({ flags: OFF, isChecking: false });
        });
    });

    it("does not ask again on a later mount after a first read that failed, and does not say it is checking", async () => {
        harness.action = vi.fn(async () => {
            throw new Error("offline");
        });

        const { result } = renderHook(() => useRelayFlags(), { wrapper });

        await waitFor(() => {
            expect(result.current.isChecking).toBe(false);
        });

        const { result: later } = renderHook(() => useRelayFlags(), { wrapper });

        expect(later.current).toStrictEqual({ flags: OFF, isChecking: false });
        expect(harness.action).toHaveBeenCalledTimes(1);
    });

    it("keeps the earlier answer when a later read fails", async () => {
        const { result } = renderHook(() => useRelayFlags(), { wrapper });

        await waitFor(() => {
            expect(result.current.flags).toStrictEqual(ON);
        });

        harness.action.mockImplementation(async () => {
            throw new Error("offline");
        });
        await act(async () => {
            await harness.client.refetchQueries();
        });

        expect(harness.action).toHaveBeenCalledTimes(2);
        expect(result.current).toStrictEqual({ flags: ON, isChecking: false });
    });

    it("never gives one account's answer to another: the new account is asked, and checking until it answers", async () => {
        const { rerender, result } = renderHook(() => useRelayFlags(), { wrapper });

        await waitFor(() => {
            expect(result.current.flags).toStrictEqual(ON);
        });

        let release: (value: typeof OFF) => void = () => {};

        harness.action.mockImplementation(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the TypeScript lib of this project predates Promise.withResolvers
                await new Promise<typeof OFF>((resolve) => {
                    release = resolve;
                }),
        );
        harness.session = { data: { user: { id: "bob" } }, isPending: false };
        rerender();

        expect(result.current).toStrictEqual({ flags: OFF, isChecking: true });
        await waitFor(() => {
            expect(harness.action).toHaveBeenCalledTimes(2);
        });
        act(() => {
            release(OFF);
        });
        await waitFor(() => {
            expect(result.current).toStrictEqual({ flags: OFF, isChecking: false });
        });
    });

    it("asks nothing and reads off for a signed-out visitor or a session without a token", () => {
        harness.session = { data: null, isPending: false };

        const { result: signedOut } = renderHook(() => useRelayFlags(), { wrapper });

        expect(signedOut.current).toStrictEqual({ flags: OFF, isChecking: false });

        harness.session = { data: { user: { id: "alice" } }, isPending: false };
        harness.auth = { isAuthenticated: false, isLoading: false };

        const { result: noToken } = renderHook(() => useRelayFlags(), { wrapper });

        expect(noToken.current).toStrictEqual({ flags: OFF, isChecking: false });
        expect(harness.action).not.toHaveBeenCalled();
    });

    it("says it is checking, and asks nothing, while the session or the token is still loading", () => {
        harness.session = { data: null, isPending: true };

        const { result: session } = renderHook(() => useRelayFlags(), { wrapper });

        expect(session.current).toStrictEqual({ flags: OFF, isChecking: true });

        harness.session = { data: { user: { id: "alice" } }, isPending: false };
        harness.auth = { isAuthenticated: false, isLoading: true };

        const { result: token } = renderHook(() => useRelayFlags(), { wrapper });

        expect(token.current).toStrictEqual({ flags: OFF, isChecking: true });
        expect(harness.action).not.toHaveBeenCalled();
    });

    it("asks again when the connection returns", async () => {
        const { result } = renderHook(() => useRelayFlags(), { wrapper });

        await waitFor(() => {
            expect(result.current.flags).toStrictEqual(ON);
        });

        harness.action.mockImplementation(async () => OFF);
        act(() => {
            onlineManager.setOnline(false);
        });
        act(() => {
            onlineManager.setOnline(true);
        });

        await waitFor(() => {
            expect(result.current.flags).toStrictEqual(OFF);
        });
    });
});

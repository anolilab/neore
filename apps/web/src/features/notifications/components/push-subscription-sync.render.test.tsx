/** A replaced session: the server may answer for the old one while the bearer still names it, so this browser asks only once the bearer is the new one's. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
    return {
        register: vi.fn(async () => null),
        sessionId: "old",
        status: vi.fn(async () => {
            return { current: false, subscribed: true };
        }),
        token: null as string | null,
    };
});

vi.mock("@lunora/react", () => {
    return {
        useAuth: () => {
            return { token: state.token };
        },
    };
});
vi.mock("@/lib/auth/client", () => {
    return {
        authClient: {
            useSession: () => {
                return { data: { session: { id: state.sessionId } } };
            },
        },
    };
});
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});
vi.mock("../lib/web-push-client", () => {
    return {
        renewBrowserPush: async (readStatus: (endpoint: string) => Promise<{ current: boolean }>, register: (payload: unknown) => Promise<unknown>) => {
            const { current } = await readStatus("https://push.example/1");

            if (!current) {
                await register({});
            }
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const crpc = {
        notifications: {
            push: {
                getPushSubscriptionStatus: {
                    queryOptions: () => {
                        return { queryFn: state.status, queryKey: ["status"] };
                    },
                },
                subscribePush: {
                    mutationOptions: () => {
                        return { mutationFn: state.register };
                    },
                },
            },
        },
    };

    return { useCRPC: () => crpc };
});

const { default: PushSubscriptionSync } = await import("./push-subscription-sync");

const bearerOf = (sid: string): string => `e30.${btoa(JSON.stringify({ sid, sub: "user" }))}.signature`;

describe("PushSubscriptionSync", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.sessionId = "old";
        state.token = bearerOf("old");
        state.status.mockResolvedValue({ current: true, subscribed: true });
    });

    it("registers this browser again after the session was replaced, once the bearer names the new one", async () => {
        const client = new QueryClient();
        const app = () => (
            <QueryClientProvider client={client}>
                <PushSubscriptionSync />
            </QueryClientProvider>
        );
        const { rerender } = render(app());

        await waitFor(() => expect(state.status).toHaveBeenCalledOnce());
        expect(state.register).not.toHaveBeenCalled();

        state.sessionId = "new";
        rerender(app());
        await Promise.resolve();
        expect(state.status).toHaveBeenCalledOnce();

        state.token = bearerOf("new");
        state.status.mockResolvedValue({ current: false, subscribed: true });
        rerender(app());

        await waitFor(() => expect(state.register).toHaveBeenCalledOnce());
        expect(state.status).toHaveBeenCalledTimes(2);
    });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useUsageLimits } from "./use-usage-limits";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const source = vi.hoisted(() => {
    return { agents: vi.fn(), credits: vi.fn(), hasAgentQuotas: false, limits: vi.fn(), organization: undefined as { id: string; name: string } | undefined };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthActiveOrganization: () => {
            return { data: source.organization };
        },
        useAuthSession: () => {
            return { data: { user: { id: "user-1" } } };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const crpc = {
        auth: {
            billing: {
                getMemberCredits: {
                    queryOptions: () => {
                        return { queryFn: source.credits, queryKey: ["credits"] };
                    },
                },
            },
        },
        chat: {
            functions: {
                getMessageRateLimit: {
                    queryOptions: () => {
                        return { queryFn: source.limits, queryKey: ["limits"] };
                    },
                },
            },
        },
    };

    return { useCRPC: () => crpc };
});
vi.mock("@/lib/native/agent-quotas", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/native/agent-quotas")>()), readAgentQuotas: source.agents };
});
vi.mock("@/lib/native/use-native-capability", () => {
    return { useNativeCapability: () => source.hasAgentQuotas };
});

const never = async (): Promise<never> => new Promise(() => {});

const start = (options?: { enabled: boolean }) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

    return { client, ...renderHook(() => useUsageLimits(options), { wrapper }) };
};

beforeEach(() => {
    vi.resetAllMocks();
    source.hasAgentQuotas = false;
    source.organization = undefined;
    source.limits.mockResolvedValue(null);
    source.credits.mockResolvedValue(null);
    source.agents.mockResolvedValue([]);
});

describe("useUsageLimits", () => {
    it("does not call an account unlimited next to an error", async () => {
        const { client, result } = start();

        await waitFor(() => expect(result.current.isUnlimited).toBe(true));

        source.limits.mockRejectedValue(new Error("offline"));
        await act(async () => client.refetchQueries({ queryKey: ["limits"] }));

        await waitFor(() => expect(result.current.errors).toEqual(["Could not load your limits."]));
        expect(result.current.isUnlimited).toBe(false);
    });

    it("reports credits that cannot be read, for a member of an organization only", async () => {
        source.credits.mockRejectedValue(new Error("offline"));

        const alone = start();

        await waitFor(() => expect(alone.result.current.pending).toBe(false));
        expect(source.credits).not.toHaveBeenCalled();
        expect(alone.result.current.errors).toEqual([]);

        source.organization = { id: "org-1", name: "Acme" };

        const member = start();

        await waitFor(() => expect(member.result.current.errors).toEqual(["Could not load your credits."]));
        expect(member.result.current.pending).toBe(false);
    });

    it("shows whole credits, and counts a started one as used", async () => {
        source.organization = { id: "org-1", name: "Acme" };
        source.credits.mockResolvedValue({ creditOverride: null, effectiveCredits: 5000, usedCredits: 4300.402 });

        const { result } = start();

        await waitFor(() =>
            expect(result.current.groups.find(({ id }) => id === "credits")?.rows[0]).toMatchObject({
                detail: "4,301 of 5,000 used",
                remaining: "699 of 5,000 left",
            }),
        );
    });

    it("asks nothing until it may", () => {
        source.hasAgentQuotas = true;
        source.organization = { id: "org-1", name: "Acme" };

        const { result } = start({ enabled: false });

        expect(result.current.pending).toBe(true);
        expect([source.agents, source.credits, source.limits].map((ask) => ask.mock.calls.length)).toEqual([0, 0, 0]);
    });

    it("names an agent's pool only where there is more than one", async () => {
        const quota = (id: string, pools: { label?: string; meters: { label?: string; usedPercent: number }[] }[]) => {
            return { agentKey: id, agentLabel: id, at: 0, id, pools };
        };

        source.hasAgentQuotas = true;
        source.agents.mockResolvedValue([
            quota("one", [{ label: "Plan", meters: [{ label: "Weekly limit", usedPercent: 10 }, { usedPercent: 20 }] }]),
            quota("two", [
                { label: "Plan", meters: [{ label: "Weekly limit", usedPercent: 10 }] },
                { label: "Extra", meters: [{ label: "Weekly limit", usedPercent: 10 }] },
            ]),
        ]);

        const { result } = start();

        await waitFor(() => expect(result.current.groups).toHaveLength(2));
        expect(result.current.groups.map((group) => group.rows.map((row) => row.label))).toEqual([
            ["Weekly limit", "Plan"],
            ["Plan · Weekly limit", "Extra · Weekly limit"],
        ]);
    });

    it("waits for every source it asks, and for no other", async () => {
        source.agents.mockImplementation(never);
        source.credits.mockImplementation(never);

        // In a browser, outside an organization, the daily limits are all there is.
        const browser = start();

        await waitFor(() => expect(browser.result.current.pending).toBe(false));

        source.hasAgentQuotas = true;

        const desktop = start();

        await waitFor(() => expect(desktop.result.current.isUnlimited).toBe(true));
        expect(desktop.result.current.pending).toBe(true);

        source.hasAgentQuotas = false;
        source.organization = { id: "org-1", name: "Acme" };

        const member = start();

        await waitFor(() => expect(member.result.current.isUnlimited).toBe(true));
        expect(member.result.current.pending).toBe(true);
    });
});

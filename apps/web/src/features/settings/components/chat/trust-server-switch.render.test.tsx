/**
 * The per-server trust switch: a new trust is offered only while runs use the quick check, but a trust already given is
 * account-wide and stays revocable where the active organization turns the check off.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TrustServerSwitch } from "./trust-server-switch";

const harness = vi.hoisted(() => {
    return { pending: false, quickCheckOn: false, trusted: [] as string[], unavailable: false };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@neore/backend/chat/low-risk-trust", () => {
    return { connectorTrustId: (slug: string) => `connector:${slug}`, mcpTrustId: (name: string) => `mcp:${name}` };
});

vi.mock("@/features/auth/hooks/use-effective-setting", () => {
    return {
        useEffectiveSetting: () => {
            return {
                pending: harness.pending,
                unavailable: harness.unavailable,
                value: (_key: string, stored: boolean | undefined) => (harness.quickCheckOn ? true : (stored ?? false)),
            };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    tool_permissions: {
                        getToolPermissionSettings: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        return { autoApproveLowRisk: false, lowRiskTrustedServers: harness.trusted };
                                    },
                                    queryKey: ["tool-permission-settings"],
                                };
                            },
                        },
                        setLowRiskTrustedServer: {
                            mutationOptions: () => {
                                return { mutationFn: vi.fn() };
                            },
                        },
                    },
                },
            };
        },
    };
});

const renderSwitch = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

    return { client, ...render(<TrustServerSwitch server={{ kind: "connector", name: "Docs", slug: "docs" }} />, { wrapper }) };
};

beforeEach(() => {
    harness.pending = false;
    harness.quickCheckOn = false;
    harness.trusted = [];
    harness.unavailable = false;
});

describe("TrustServerSwitch", () => {
    it("offers no new trust while the quick check is off for the active organization", async () => {
        const { client } = renderSwitch();

        // Once the settings have arrived, so the switch would show if nothing hid it.
        await waitFor(() => {
            expect(client.getQueryData(["tool-permission-settings"])).toBeDefined();
        });

        expect(screen.queryByRole("switch")).toBeNull();
    });

    it("offers a new trust while runs use the quick check", async () => {
        harness.quickCheckOn = true;
        renderSwitch();

        expect(await screen.findByRole("switch")).toBeTruthy();
    });

    it("offers no new trust while the policy is loading or could not be read, though the stored quick check is on", async () => {
        harness.quickCheckOn = true;
        harness.unavailable = true;

        const { client } = renderSwitch();

        await waitFor(() => {
            expect(client.getQueryData(["tool-permission-settings"])).toBeDefined();
        });

        expect(screen.queryByRole("switch")).toBeNull();
    });

    it("keeps a trust already given revocable though the active organization turns the check off", async () => {
        harness.trusted = ["connector:docs"];
        renderSwitch();

        const trust = await screen.findByRole("switch");

        expect(trust.getAttribute("aria-checked")).toBe("true");
    });
});

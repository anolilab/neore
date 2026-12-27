import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import UsageProjectBreakdown from "./usage-project-breakdown";

const COMES_WITH_TEAM = /comes with Team/u;

const state = vi.hoisted(() => {
    return { organizationRead: { current: undefined as unknown as () => Promise<unknown> } };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@/features/settings/hooks/use-usage-today", () => {
    return {
        keepAcrossDayTurn: (options: object) => options,
        useUsageToday: () => {
            return { failed: false, today: "2026-09-30", zone: "UTC" };
        },
    };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return { authClient: {} };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "viewer-1" } } };
        },
    };
});
// An organization administrator: the switch between Mine and Organization is theirs.
vi.mock("@/features/auth/hooks/organization-management", () => {
    return {
        useActiveOrganization: () => {
            return { data: { id: "org-1" } };
        },
        useHasPermission: () => {
            return { data: { success: true } };
        },
    };
});
vi.mock("@/features/team-plan/components/team-line", () => {
    return { default: ({ actionLabel, title }: { actionLabel: string; title: string }) => <p>{`${title} | ${actionLabel}`}</p> };
});
vi.mock("@neore/backend/api", () => {
    return { api: { usage: { organization: { getOrganizationProjectUsage: "organization" } } } };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useAction: () => async () => await state.organizationRead.current(),
        useCRPC: () => {
            return {
                usage: {
                    activity: {
                        getProjectBreakdown: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        return {
                                            noProject: { costMicrodollars: 0, replies: 0, tokens: 0 },
                                            projects: [{ costMicrodollars: 140, projectKey: "p", replies: 2, title: "Alpha", tokens: 2 }],
                                            total: { costMicrodollars: 140, replies: 2, tokens: 2 },
                                            truncated: false,
                                        };
                                    },
                                    queryKey: ["breakdown"],
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

const refusal = (shape: "better-auth" | "lunora") =>
    shape === "lunora"
        ? Object.assign(new Error("This needs an organization on the Team plan."), { data: { code: "TEAM_PLAN_REQUIRED" } })
        : { error: { code: "TEAM_PLAN_REQUIRED" } };

describe("UsageProjectBreakdown without Team", () => {
    beforeEach(() => {
        state.organizationRead.current = async () => {
            throw refusal("lunora");
        };
    });

    it("keeps Mine as it is and says on Organization that the organization's usage comes with Team, instead of an error", async () => {
        const user = userEvent.setup();

        render(<UsageProjectBreakdown backfilling={false} days={30} />, { wrapper });

        expect(await screen.findByText("Alpha")).toBeDefined();
        await user.click(screen.getByRole("button", { name: "Organization" }));

        expect(await screen.findByText("The organization's usage comes with Team | Get Team")).toBeDefined();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.queryByText("Could not load the project breakdown.")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Mine" }));
        expect(await screen.findByText("Alpha")).toBeDefined();
        expect(screen.queryByText(COMES_WITH_TEAM)).toBeNull();
    });

    it("still shows a real failure as an error", async () => {
        const user = userEvent.setup();

        state.organizationRead.current = async () => {
            throw new Error("boom");
        };
        render(<UsageProjectBreakdown backfilling={false} days={30} />, { wrapper });
        await screen.findByText("Alpha");
        await user.click(screen.getByRole("button", { name: "Organization" }));

        const alert = await screen.findByRole("alert", {}, { timeout: 5000 });

        expect(alert.textContent).toBe("Could not load the project breakdown.");
        expect(screen.queryByText(COMES_WITH_TEAM)).toBeNull();
    });
});

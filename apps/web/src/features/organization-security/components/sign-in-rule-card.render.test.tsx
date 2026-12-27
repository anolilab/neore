import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import SignInRuleCard from "./sign-in-rule-card";

const state = vi.hoisted(() => {
    return {
        features: { current: { signInRule: true } as undefined | { signInRule: boolean } },
        openSettings: vi.fn(),
        readiness: { members: [] as { email: string; name: string; userId: string }[], total: 3 },
        security: { current: {} as Record<string, unknown> },
        securityReads: vi.fn(),
        setRule: vi.fn(),
        showError: vi.fn(),
        twoFactorEnabled: { current: true },
        verifyTotp: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: state.showError };
});
vi.mock("@/components/settings/settings-link", () => {
    return { useOpenSettings: () => state.openSettings };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return { authClient: { twoFactor: { verifyTotp: state.verifyTotp } } };
        },
    };
});
vi.mock("@/features/auth/hooks/organization-management", () => {
    return {
        useActiveOrganization: () => {
            return { data: { id: "org-1" } };
        },
    };
});
vi.mock("../hooks/use-security-features", () => {
    return { useSecurityFeatures: () => state.features.current };
});
vi.mock("@/lib/lunora/crpc", () => {
    const query = (key: string, read: () => unknown) => {
        return {
            queryOptions: () => {
                return { queryFn: async () => read(), queryKey: [key] };
            },
        };
    };

    return {
        useAction: () => state.setRule,
        useCRPC: () => {
            return {
                organization_security: {
                    functions: {
                        getMySignInStanding: query("standing", () => {
                            return { twoFactorEnabled: state.twoFactorEnabled.current };
                        }),
                        getOrganizationSecurity: query("security", () => {
                            state.securityReads();

                            return state.security.current;
                        }),
                        listMembersWithoutSecondFactor: query("members", () => state.readiness),
                    },
                },
            };
        },
    };
});

const renderCard = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
        <QueryClientProvider client={client}>
            <SignInRuleCard />
        </QueryClientProvider>,
    );

    return { client };
};

/** The dialog's own button; the switch is "Require two-factor sign-in". */
const REQUIRE_IT = /^Require it/u;

const lockOut = Object.assign(new Error("would lock you out"), { data: { code: "WOULD_LOCK_OUT" } });

describe("the sign-in rule card", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        // The code field asks where its slots are drawn, which jsdom cannot say.
        document.elementFromPoint = () => null;
        state.features.current = { signInRule: true };
        state.readiness = { members: [{ email: "bo@example.com", name: "Bo", userId: "u2" }], total: 3 };
        state.security.current = { canEdit: true, organizationId: "org-1", revision: 4, signInRule: null };
        state.twoFactorEnabled.current = true;
    });

    it("shows who has no second factor, and turns the rule on after asking", async () => {
        const user = userEvent.setup();

        state.setRule.mockResolvedValue({ revision: 5 });
        renderCard();

        await screen.findByText("No second factor yet: Bo");
        await user.click(screen.getByRole("switch", { name: "Require two-factor sign-in" }));
        expect(state.setRule).not.toHaveBeenCalled();
        await user.click(await screen.findByRole("button", { name: REQUIRE_IT }));

        await waitFor(() => expect(state.setRule).toHaveBeenCalledWith({ expectedRevision: 4, organizationId: "org-1", signInRule: "strong" }));
    });

    it("asks an owner whose own sign-in would fail for a code, then saves", async () => {
        const user = userEvent.setup();

        state.setRule.mockRejectedValueOnce(lockOut).mockResolvedValueOnce({ revision: 5 });
        state.verifyTotp.mockResolvedValue({});
        renderCard();

        await user.click(await screen.findByRole("switch"));
        await user.click(await screen.findByRole("button", { name: REQUIRE_IT }));
        await user.type(await screen.findByLabelText("Code from your authenticator app"), "123456");
        await user.click(screen.getByRole("button", { name: "Confirm code" }));

        await waitFor(() => expect(state.setRule).toHaveBeenCalledTimes(2));
    });

    it("sends an owner with no second factor to set one up", async () => {
        const user = userEvent.setup();

        state.twoFactorEnabled.current = false;
        state.setRule.mockRejectedValue(lockOut);
        renderCard();

        await user.click(await screen.findByRole("switch"));
        await user.click(await screen.findByRole("button", { name: REQUIRE_IT }));
        await user.click(await screen.findByRole("button", { name: "Open security settings" }));

        expect(state.openSettings).toHaveBeenCalledWith("auth-security");
    });

    it("keeps the switch of a rule that is on when the feature is taken away, so the owner can end it", async () => {
        const user = userEvent.setup();

        state.features.current = { signInRule: false };
        state.security.current = { canEdit: true, organizationId: "org-1", revision: 5, signInRule: "strong" };
        state.setRule.mockResolvedValue({ revision: 6 });
        renderCard();

        await user.click(await screen.findByRole("switch"));
        await waitFor(() => expect(state.setRule).toHaveBeenCalledWith({ expectedRevision: 5, organizationId: "org-1", signInRule: null }));
    });

    it.each([
        ["the feature is off", { features: { signInRule: false }, security: {} }],
        ["the feature is not known yet", { features: undefined, security: {} }],
        ["the person is no owner", { features: { signInRule: true }, security: { canEdit: false } }],
        ["the answer is for another organization", { features: { signInRule: true }, security: { organizationId: "org-2" } }],
    ])("shows nothing when %s", async (_name, { features, security }) => {
        state.features.current = features;
        state.security.current = { ...state.security.current, ...security };

        const { client } = renderCard();

        await waitFor(() => expect(state.securityReads).toHaveBeenCalled());
        // The answer is in once its query says so; what it draws is drawn by then.
        await waitFor(() => expect(client.getQueryState(["security", "org-1"])?.status).toBe("success"));
        expect(screen.queryByText("Sign-in security")).toBeNull();
    });

    it("asks before it turns the rule off without Team, because it cannot be turned on again", async () => {
        const user = userEvent.setup();

        state.security.current = { canEdit: true, isTeamPlan: false, organizationId: "org-1", revision: 4, signInRule: "strong" };
        state.setRule.mockResolvedValue({ revision: 5 });
        renderCard();
        await user.click(await screen.findByRole("switch"));

        expect(state.setRule).not.toHaveBeenCalled();

        await user.click(await screen.findByRole("button", { name: "Turn off" }));

        expect(state.setRule).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 4, organizationId: "org-1", signInRule: null });
    });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AccessLimitsCard from "./access-limits-card";
import AuditLogCard from "./audit-log-card";
import DomainsCard from "./domains-card";
import ScimCard from "./scim-card";
import SecurityCard from "./security-card";
import SignInRuleCard from "./sign-in-rule-card";
import SsoCard from "./sso-card";

const ALL_OPEN = { accessLimits: true, auditLog: true, domainJoin: true, scim: true, signInRule: true, sso: true };
const NONE_OPEN = { accessLimits: false, auditLog: false, domainJoin: false, scim: false, signInRule: false, sso: false };

const state = vi.hoisted(() => {
    return {
        domains: { current: [] as object[] },
        features: { current: undefined as unknown },
        isOwner: { current: true },
        rules: { current: {} as Record<string, unknown> },
        scim: { current: undefined as unknown },
        sso: { current: undefined as unknown },
        startCheckout: vi.fn(),
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings[0], message: strings[0] };
        },
        plural: (value: number, { one, other }: { one: string; other: string }) => (value === 1 ? one : other).replace("#", () => String(value)),
    };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string; message?: string }) => descriptor.message ?? descriptor.id, date: () => "Jan 1, 2027", locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@neore/backend/api", () => {
    const names = (module: string) => new Proxy({}, { get: (_target, name) => `${module}.${String(name)}` });

    return { api: { organization_security: { domains: names("domains"), functions: names("functions") }, scim: { functions: names("scim") } } };
});
vi.mock("@/components/settings/settings-link", () => {
    return { useOpenSettings: () => vi.fn() };
});
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});
vi.mock("@/lib/download", () => {
    return { saveBlob: vi.fn() };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return { authClient: { twoFactor: { verifyTotp: vi.fn() } } };
        },
    };
});
vi.mock("@/features/auth/hooks/organization-management", () => {
    return {
        useActiveOrganization: () => {
            return { data: { id: "org-1", members: [] } };
        },
    };
});
vi.mock("@/features/billing/hooks/use-checkout", () => {
    return {
        default: () => {
            return { isPending: false, startCheckout: state.startCheckout };
        },
    };
});
vi.mock("@/features/team-plan/hooks/use-team-plan", () => {
    return {
        useTeamPlan: () => {
            return { hadTeam: true, isKnown: true, isOwner: state.isOwner.current, isTeamPlan: false, organizationId: "org-1", teamEndedAt: null };
        },
    };
});
vi.mock("../hooks/use-organization-security", () => {
    return {
        useOwnedOrganizationSecurity: () => {
            return { features: state.features.current, organizationId: "org-1", refresh: vi.fn(), rules: state.rules.current };
        },
    };
});
vi.mock("../hooks/use-organization-sso", () => {
    return {
        organizationSsoKey: (id: string) => ["sso", id],
        useOrganizationSso: () => {
            return { data: state.sso.current, isError: false, refetch: vi.fn() };
        },
    };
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
        useAction: () => vi.fn(),
        useCRPC: () => {
            return {
                organization_security: {
                    domains: { listDomains: query("domains", () => state.domains.current) },
                    functions: {
                        getMySignInStanding: query("standing", () => {
                            return { twoFactorEnabled: true };
                        }),
                        listMembersWithoutSecondFactor: query("members", () => {
                            return { members: [], total: 0 };
                        }),
                    },
                },
                scim: { functions: { getScim: query("scim", () => state.scim.current) } },
            };
        },
        useLunora: () => {
            return { mutation: vi.fn(), query: vi.fn() };
        },
    };
});

const SETUP = { assertionUrl: "https://app.test/acs", entityId: "https://app.test/metadata", redirectUrl: "https://app.test/callback" };
const BASE_RULES = {
    auditLogSince: null,
    domainJoin: false,
    ipRanges: [],
    isAddressLimited: false,
    isTeamPlan: false,
    revision: 1,
    sessionMaxHours: null,
    signInRule: null,
};

const renderCards = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    return {
        client,
        ...render(
            <QueryClientProvider client={client}>
                <SecurityCard />
                <SignInRuleCard />
                <AccessLimitsCard />
                <DomainsCard />
                <SsoCard />
                <ScimCard />
                <AuditLogCard />
            </QueryClientProvider>,
        ),
    };
};

const SIX = ["Single sign-on", "Company domains", "User directory", "Sign-in rule", "Session and address limits", "Audit log"];

describe("the security cards without Team", () => {
    beforeEach(() => {
        state.startCheckout.mockReset();
        state.isOwner.current = true;
        state.features.current = ALL_OPEN;
        state.rules.current = BASE_RULES;
        state.domains.current = [];
        state.scim.current = { baseUrl: "https://api.test/scim/v2", connection: null, isEnding: false, isTeamPlan: false };
        state.sso.current = { connection: null, setup: SETUP };
    });

    it("lists the six open features that are not set up in one card, each once, with one button that starts the Team checkout", async () => {
        const user = userEvent.setup();

        renderCards();

        await screen.findByText("Security");

        for (const title of SIX) {
            expect(screen.getAllByText(title)).toHaveLength(1);
        }

        expect(screen.getAllByRole("button", { name: "Get Team" })).toHaveLength(1);
        await user.click(screen.getByRole("button", { name: "Get Team" }));
        expect(state.startCheckout).toHaveBeenCalledExactlyOnceWith("team");
        // None of the six cards of their own: each one would only offer to set the feature up.
        expect(screen.queryByRole("switch")).toBeNull();
        expect(screen.queryByText("No identity provider connected")).toBeNull();
        expect(screen.queryByText("No directory connected")).toBeNull();
        expect(screen.queryByText("Add a domain")).toBeNull();
    });

    it("gives an admin who cannot buy Team the line without the button", async () => {
        state.isOwner.current = false;
        renderCards();

        await screen.findByText("Security");
        expect(screen.queryByRole("button", { name: "Get Team" })).toBeNull();
        expect(screen.getByText("Ask an owner of the organization to get Team.")).toBeDefined();
    });

    it("lists only the features that are open", async () => {
        state.features.current = { ...NONE_OPEN, sso: true };
        renderCards();

        await screen.findByText("Security");

        // Single sign-on opens the domains card too: domains are what it needs.
        expect(screen.getByText("Single sign-on")).toBeDefined();
        expect(screen.getByText("Company domains")).toBeDefined();
        expect(screen.queryByText("Audit log")).toBeNull();
        expect(screen.queryByText("User directory")).toBeNull();
    });

    it("shows no card at all when no feature is open", async () => {
        state.features.current = NONE_OPEN;
        const { client, container } = renderCards();

        // Everything the cards ask for has been answered, and still none is shown.
        await waitFor(() => {
            expect(client.getQueryCache().getAll().length).toBeGreaterThan(0);
            expect(client.isFetching()).toBe(0);
        });

        expect(screen.queryByText("Security")).toBeNull();
        expect(container.textContent).toBe("");
    });

    it("leaves a feature that is set up in its own card, where only what is refused is closed", async () => {
        state.rules.current = {
            ...BASE_RULES,
            auditLogSince: 5,
            isAddressLimited: true,
            ipRanges: ["203.0.113.0/24"],
            sessionMaxHours: 8,
            signInRule: "strong",
        };
        state.domains.current = [{ createdAt: 1, domain: "acme.com", id: "d1", isVerified: true, lapsesAt: null, recordName: "_n.acme.com", recordValue: "v" }];
        state.sso.current = {
            connection: { clientId: "c", domains: ["acme.com"], emailField: null, issuer: "https://idp.test", protocol: "oidc" },
            setup: SETUP,
        };
        state.scim.current = {
            baseUrl: "https://api.test/scim/v2",
            connection: { closed: 0, createdAt: 1, lastUsedAt: null, people: 3 },
            isEnding: false,
            isTeamPlan: false,
        };
        renderCards();

        // Everything is set up, so there is nothing for the Security card to list.
        expect(await screen.findByText("Remove")).toBeDefined();
        expect(screen.queryByText("Security")).toBeNull();
        expect(screen.queryByText("All of this comes with Team")).toBeNull();
        // Taking back, renewing and removing stay possible.
        expect(await screen.findByRole("button", { name: "New token" })).toBeDefined();
        expect(screen.getByRole("button", { name: "Disconnect" })).toBeDefined();
        expect(Object.hasOwn(screen.getByRole("switch", { name: "Require two-factor sign-in" }).dataset, "disabled")).toBe(false);
        expect(Object.hasOwn(screen.getByRole("switch", { name: "Keep an audit log" }).dataset, "disabled")).toBe(false);
        // What needs Team is closed or absent: a new domain, a new directory, a rule that tightens, reading the log.
        expect(screen.queryByText("Add a domain")).toBeNull();
        expect(screen.queryByRole("button", { name: "Connect a directory" })).toBeNull();
        expect(Object.hasOwn(screen.getByRole("switch", { name: "Require single sign-on" }).dataset, "disabled")).toBe(true);
        expect(screen.queryByRole("button", { name: "Export CSV" })).toBeNull();
        expect(screen.getByText("Reading the audit log comes with Team")).toBeDefined();
    });
});

describe("the security cards on Team", () => {
    beforeEach(() => {
        state.features.current = ALL_OPEN;
        state.rules.current = { ...BASE_RULES, isTeamPlan: true };
        state.domains.current = [];
        state.scim.current = { baseUrl: "https://api.test/scim/v2", connection: null, isEnding: false, isTeamPlan: true };
        state.sso.current = { connection: null, setup: SETUP };
    });

    it("show the six cards of their own, and no Security card or line", async () => {
        renderCards();

        expect(await screen.findByText("No identity provider connected")).toBeDefined();
        expect(await screen.findByText("No directory connected")).toBeDefined();
        expect(screen.getByRole("switch", { name: "Require two-factor sign-in" })).toBeDefined();
        expect(screen.getByRole("switch", { name: "Keep an audit log" })).toBeDefined();
        expect(screen.getByText("Add a domain")).toBeDefined();
        expect(screen.queryByText("Security")).toBeNull();
        expect(screen.queryByText("All of this comes with Team")).toBeNull();
        expect(screen.queryByRole("button", { name: "Get Team" })).toBeNull();
    });

    it("show the same when an answer from before the plan field comes without it", async () => {
        state.rules.current = Object.fromEntries(Object.entries(BASE_RULES).filter(([key]) => key !== "isTeamPlan"));
        renderCards();

        expect(await screen.findByText("No identity provider connected")).toBeDefined();
        expect(screen.queryByText("Security")).toBeNull();
    });
});

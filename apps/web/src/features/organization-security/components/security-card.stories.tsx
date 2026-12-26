import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { expect, within } from "storybook/test";

import type { TeamPlanOptions } from "@/storybook/fixtures/team-plan";
import { teamPlanFixtures } from "@/storybook/fixtures/team-plan";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";

import AccessLimitsCard from "./access-limits-card";
import AuditLogCard from "./audit-log-card";
import DomainsCard from "./domains-card";
import ScimCard from "./scim-card";
import SecurityCard from "./security-card";
import SignInRuleCard from "./sign-in-rule-card";
import SsoCard from "./sso-card";

const { domains, functions } = api.organization_security;

const SETUP = {
    assertionUrl: "https://app.example.com/api/auth/sso/saml2/sp/acs/org-sso-acme",
    entityId: "https://app.example.com/api/auth/sso/saml2/sp/metadata?providerId=org-sso-acme",
    redirectUrl: "https://app.example.com/api/auth/sso/callback/org-sso-acme",
};
const OPEN = { accessLimits: true, auditLog: true, domainJoin: true, scim: true, signInRule: true, sso: true };
const CLOSED = { accessLimits: false, auditLog: false, domainJoin: false, scim: false, signInRule: false, sso: false };
const CONNECTION = { clientId: "neore", domains: ["acme.com"], emailField: null, issuer: "https://login.acme.com", protocol: "oidc" } as const;

const handlersFor = ({ connected = false, features = OPEN, plan }: { connected?: boolean; features?: typeof OPEN; plan: TeamPlanOptions }) => {
    return {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...teamPlanFixtures(plan),
                    lunora(functions.getSecurityFeatures, features),
                    lunora(
                        domains.listDomains,
                        connected
                            ? [
                                  {
                                      createdAt: 1,
                                      domain: "acme.com",
                                      id: "d1",
                                      isVerified: true,
                                      lapsesAt: null,
                                      recordName: "_neore-verify.acme.com",
                                      recordValue: "neore-verify=3f1c0a9b",
                                  },
                              ]
                            : [],
                    ),
                    lunora(api.scim.functions.getScim, {
                        baseUrl: "https://api.example.com/scim/v2",
                        connection: connected ? { closed: 0, createdAt: 1, lastUsedAt: null, people: 12 } : null,
                        isEnding: false,
                        isTeamPlan: plan.isTeamPlan ?? false,
                    }),
                    lunora(functions.listMembersWithoutSecondFactor, { members: [], total: 12 }),
                    lunora(functions.getMySignInStanding, {
                        address: null,
                        email: "owner@example.com",
                        hasPassword: true,
                        refusals: [],
                        twoFactorEnabled: true,
                    }),
                ),
                sso: [
                    http.get("*/api/auth/organization-sso/get", () =>
                        HttpResponse.json({ connection: connected ? CONNECTION : null, isTeamPlan: plan.isTeamPlan ?? false, setup: SETUP }),
                    ),
                ],
            },
        },
    };
};

/** The organization settings' security cards, in the order they stand in. Without Team the Security card takes the place of the ones not set up. */
const meta = {
    component: SecurityCard,
    decorators: [
        (Story) => (
            <div className="flex w-[44rem] max-w-full flex-col gap-4">
                <Story />
                <SignInRuleCard />
                <AccessLimitsCard />
                <DomainsCard />
                <SsoCard />
                <ScimCard />
                <AuditLogCard />
            </div>
        ),
    ],
    parameters: { layout: "padded", persona: "org-member" },
    title: "Settings/Organization security without Team",
} satisfies Meta<typeof SecurityCard>;

export default meta;

type Story = StoryObj<typeof meta>;

const WAIT = { timeout: 15_000 } as const;

/** One card, one line each and one button: with Team it is replaced by the six real ones. */
export const OneCardForAllSix: Story = {
    parameters: handlersFor({ plan: { isTeamPlan: false } }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await canvas.findByText("All of this comes with Team", {}, WAIT);
        await expect(canvas.getAllByRole("button", { name: "Get Team" })).toHaveLength(1);
        await expect(canvas.queryByRole("switch")).toBeNull();
    },
};

/** Only single sign-on and the domains it needs are open: the card lists two. */
export const SomeOpen: Story = {
    parameters: handlersFor({ features: { ...CLOSED, sso: true }, plan: { isTeamPlan: false } }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await canvas.findByText("All of this comes with Team", {}, WAIT);
        await expect(canvas.queryByText("Audit log")).toBeNull();
    },
};

/** Everything is set up and Team has ended: each feature keeps its card, and only what needs Team is closed. */
export const SetUpAndEnded: Story = {
    parameters: handlersFor({
        connected: true,
        plan: {
            hadTeam: true,
            isTeamPlan: false,
            rules: { auditLogSince: 1_700_000_000_000, isAddressLimited: true, ipRanges: ["203.0.113.0/24"], sessionMaxHours: 8, signInRule: "strong" },
            teamEndedAt: Date.UTC(2026, 0, 12),
        },
    }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await canvas.findByText("Reading the audit log comes with Team", {}, WAIT);
        await expect(canvas.queryByText("All of this comes with Team")).toBeNull();
    },
};

/** An organization on Team, or one where the limit is off or Team is not for sale: the cards of today, and no line. */
export const OnTeam: Story = {
    parameters: handlersFor({ plan: { isTeamPlan: true } }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await canvas.findByRole("switch", { name: "Require two-factor sign-in" }, WAIT);
        await expect(canvas.queryByText("All of this comes with Team")).toBeNull();
    },
};

/** No feature is open to the organization: no card at all. */
export const NothingOpen: Story = {
    parameters: handlersFor({ features: CLOSED, plan: { isTeamPlan: false } }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await new Promise((resolve) => {
            setTimeout(resolve, 800);
        });
        await expect(canvas.queryByText("Security")).toBeNull();
    },
};

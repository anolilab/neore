import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { userEvent, within } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";
import { ORGANIZATION } from "@/storybook/session";

import type { SsoConnection } from "../lib/organization-sso";
import DomainsCard from "./domains-card";
import SsoCard from "./sso-card";

const { domains, functions } = api.organization_security;

const SETUP = {
    assertionUrl: "https://app.example.com/api/auth/sso/saml2/sp/acs/org-sso-acme",
    entityId: "https://app.example.com/api/auth/sso/saml2/sp/metadata?providerId=org-sso-acme",
    redirectUrl: "https://app.example.com/api/auth/sso/callback/org-sso-acme",
};

const CONNECTION: SsoConnection = { clientId: "neore", domains: ["acme.com"], emailField: null, issuer: "https://login.acme.com", protocol: "oidc" };

const domain = (name: string, isVerified: boolean) => {
    return {
        createdAt: 1,
        domain: name,
        id: name,
        isVerified,
        lapsesAt: null,
        recordName: `_neore-verify.${name}`,
        recordValue: "neore-verify=3f1c0a9b7d5e2468ace013579bdf",
    };
};

const handlersFor = ({
    connection = null,
    listed = [],
    signInRule = null,
}: {
    connection?: SsoConnection | null;
    listed?: ReturnType<typeof domain>[];
    signInRule?: "sso" | null;
}) => {
    return {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunora(functions.getOrganizationSecurity, {
                        auditLogSince: null,
                        canEdit: true,
                        domainJoin: false,
                        ipRanges: [],
                        isAddressLimited: false,
                        isTeamPlan: true,
                        organizationId: ORGANIZATION.id,
                        revision: 1,
                        sessionMaxHours: null,
                        signInRule,
                    }),
                    lunora(functions.getSecurityFeatures, {
                        accessLimits: false,
                        auditLog: false,
                        domainJoin: true,
                        scim: false,
                        signInRule: false,
                        sso: true,
                    }),
                    lunora(domains.listDomains, listed),
                ),
                sso: [http.get("*/api/auth/organization-sso/get", () => HttpResponse.json({ connection, setup: SETUP }))],
            },
        },
    };
};

/** The two cards an owner sets single sign-on up with: the domains first, then the provider that signs them in. */
const meta = {
    component: SsoCard,
    decorators: [
        (Story) => (
            <div className="flex w-[44rem] max-w-full flex-col gap-6">
                <DomainsCard />
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "padded", persona: "org-member" },
    title: "Settings/Organization single sign-on",
} satisfies Meta<typeof SsoCard>;

export default meta;

type Story = StoryObj<typeof meta>;

const WAIT = { timeout: 15_000 } as const;

export const Nothing: Story = {
    parameters: handlersFor({}),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("button", { name: "Set up" }, WAIT);
    },
};

/** One domain is proved, the other waits for its DNS record. */
export const VerifyDomain: Story = {
    parameters: handlersFor({ listed: [domain("acme.com", true), domain("acme.de", false)] }),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByText("_neore-verify.acme.de", {}, WAIT);
    },
};

export const ConnectOpenId: Story = {
    parameters: handlersFor({ listed: [domain("acme.com", true)] }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await userEvent.click(await canvas.findByRole("button", { name: "Set up" }, WAIT));
        await canvas.findByLabelText("Client secret", {}, WAIT);
    },
};

export const ConnectSaml: Story = {
    parameters: handlersFor({ listed: [domain("acme.com", true)] }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await userEvent.click(await canvas.findByRole("button", { name: "Set up" }, WAIT));
        await userEvent.click(await canvas.findByRole("radio", { name: "SAML" }, WAIT));
        await canvas.findByLabelText("Metadata document (XML)", {}, WAIT);
    },
};

export const Required: Story = {
    parameters: handlersFor({ connection: CONNECTION, listed: [domain("acme.com", true)], signInRule: "sso" }),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("switch", { checked: true, name: "Require single sign-on" }, WAIT);
    },
};

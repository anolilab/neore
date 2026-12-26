import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { within } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";
import { ORGANIZATION } from "@/storybook/session";

import ScimCard from "./scim-card";

const { functions } = api.organization_security;

type Connection = { closed: number; createdAt: number; lastUsedAt: number | null; people: number };

const handlersFor = (connection: Connection | null) => {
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
                        signInRule: null,
                    }),
                    lunora(functions.getSecurityFeatures, {
                        accessLimits: false,
                        auditLog: false,
                        domainJoin: false,
                        scim: true,
                        signInRule: false,
                        sso: false,
                    }),
                    lunora(api.scim.functions.getScim, { baseUrl: "https://api.example.com/scim/v2", connection, isEnding: false, isTeamPlan: true }),
                ),
            },
        },
    };
};

const meta = {
    component: ScimCard,
    decorators: [
        (Story) => (
            <div className="w-[44rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "padded", persona: "org-member" },
    title: "Settings/Organization user provisioning",
} satisfies Meta<typeof ScimCard>;

export default meta;

type Story = StoryObj<typeof meta>;

const WAIT = { timeout: 15_000 } as const;

export const NotConnected: Story = {
    parameters: handlersFor(null),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("button", { name: "Connect a directory" }, WAIT);
    },
};

export const Connected: Story = {
    parameters: handlersFor({ closed: 2, createdAt: 1, lastUsedAt: 1, people: 41 }),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("button", { name: "Disconnect" }, WAIT);
    },
};

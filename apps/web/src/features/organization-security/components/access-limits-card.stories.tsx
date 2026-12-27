import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";
import { ORGANIZATION } from "@/storybook/session";

import AccessLimitsCard from "./access-limits-card";

const { functions } = api.organization_security;

const handlersFor = ({ ipRanges = [], sessionMaxHours = null }: { ipRanges?: string[]; sessionMaxHours?: number | null } = {}) => {
    return {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunora(functions.getOrganizationSecurity, {
                        auditLogSince: null,
                        canEdit: true,
                        domainJoin: false,
                        ipRanges,
                        isAddressLimited: ipRanges.length > 0,
                        isTeamPlan: true,
                        organizationId: ORGANIZATION.id,
                        revision: 1,
                        sessionMaxHours,
                        signInRule: null,
                    }),
                    lunora(functions.getSecurityFeatures, {
                        accessLimits: true,
                        auditLog: false,
                        domainJoin: false,
                        scim: false,
                        signInRule: false,
                        sso: false,
                    }),
                    lunora(functions.getMySignInStanding, {
                        address: "198.51.100.24",
                        email: "ada@example.com",
                        hasPassword: true,
                        refusals: [],
                        twoFactorEnabled: true,
                    }),
                    lunora(functions.setIpRanges, { revision: 2 }),
                    lunora(functions.setSessionLength, { revision: 2 }),
                ),
            },
        },
    };
};

const meta = {
    component: AccessLimitsCard,
    decorators: [
        (Story) => (
            <div className="w-[44rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "padded", persona: "org-member" },
    title: "Settings/Organization session length and network",
} satisfies Meta<typeof AccessLimitsCard>;

export default meta;

type Story = StoryObj<typeof meta>;

const WAIT = { timeout: 15_000 } as const;

/** No limit is set: any address, as long as the sign-in is used. */
export const NoLimits: Story = {
    parameters: handlersFor(),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByRole("button", { name: "Save addresses" }, WAIT)).toBeDisabled();
        await canvas.findByRole("button", { name: "Add this address" }, WAIT);
    },
};

/** Both limits set. */
export const Limited: Story = {
    parameters: handlersFor({ ipRanges: ["198.51.100.0/24", "2001:db8::/48"], sessionMaxHours: 12 }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByLabelText("Allowed IP addresses", {}, WAIT)).toHaveValue("198.51.100.0/24\n2001:db8::/48");
        await canvas.findByText("12 hours", {}, WAIT);
    },
};

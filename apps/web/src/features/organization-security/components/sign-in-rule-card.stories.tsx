import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraAnswered, lunoraHandlers } from "@/storybook/lunora";
import { ORGANIZATION } from "@/storybook/session";

import SignInRuleCard from "./sign-in-rule-card";

const { functions } = api.organization_security;

const fixturesFor = ({ members = [], signInRule = null }: { members?: string[]; signInRule?: "strong" | null }): LunoraFixture[] => [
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
    lunora(functions.getSecurityFeatures, { accessLimits: false, auditLog: false, domainJoin: false, scim: false, signInRule: true, sso: false }),
    lunora(functions.listMembersWithoutSecondFactor, {
        members: members.map((name) => {
            return { email: `${name.toLowerCase()}@example.com`, name, userId: name };
        }),
        total: 9,
    }),
    lunora(functions.setSignInRule, { revision: 2 }),
];

const handlersFor = (options: Parameters<typeof fixturesFor>[0]) => {
    return { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...fixturesFor(options)) } } };
};

const meta = {
    component: SignInRuleCard,
    decorators: [
        (Story) => (
            <div className="w-[44rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "padded", persona: "org-member" },
    title: "Settings/Organization sign-in rule",
} satisfies Meta<typeof SignInRuleCard>;

export default meta;

type Story = StoryObj<typeof meta>;

const WAIT = { timeout: 15_000 } as const;

/** Nothing is required yet, and the owner sees who would be stopped. */
export const Off: Story = {
    parameters: handlersFor({ members: ["Bo", "Cleo"] }),
    play: async ({ canvasElement }) => {
        await lunoraAnswered(functions.listMembersWithoutSecondFactor);

        const canvas = within(canvasElement);

        await expect(await canvas.findByRole("switch", { name: "Require two-factor sign-in" }, WAIT)).not.toBeChecked();
        await canvas.findByText("No second factor yet: Bo, Cleo", {}, WAIT);
    },
};

/** More members than are named: the rest are a number. */
export const ManyMissing: Story = {
    parameters: handlersFor({ members: ["Bo", "Cleo", "Dan", "Eva", "Finn", "Gil", "Hal"] }),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByText("No second factor yet: Bo, Cleo, Dan, Eva, Finn and 2 more", {}, WAIT);
    },
};

/** Required, and everyone can pass. */
export const On: Story = {
    parameters: handlersFor({ signInRule: "strong" }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByRole("switch", { name: "Require two-factor sign-in" }, WAIT)).toBeChecked();
        await canvas.findByText("Every member has a second factor.", {}, WAIT);
    },
};

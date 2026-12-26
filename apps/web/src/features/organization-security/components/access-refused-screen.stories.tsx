import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { within } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraError, lunoraHandlers } from "@/storybook/lunora";
import { ORGANIZATION } from "@/storybook/session";

import AccessRefusedScreen from "./access-refused-screen";

const { getMySignInStanding } = api.organization_security.functions;

const refused = (reason: "ip_address" | "session_expired" | "two_factor" | "two_factor_setup", hasPassword = true): LunoraFixture =>
    lunora(getMySignInStanding, {
        address: "198.51.100.24",
        email: "ada@example.com",
        hasPassword,
        refusals: [{ organizationId: ORGANIZATION.id, organizationName: ORGANIZATION.name, reason }],
        twoFactorEnabled: reason === "two_factor",
    });

const handlersFor = (fixture: LunoraFixture) => {
    return { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), fixture) } } };
};

const meta = {
    component: AccessRefusedScreen,
    parameters: { layout: "fullscreen", persona: "org-member" },
    title: "Auth/Organization refuses the sign-in",
} satisfies Meta<typeof AccessRefusedScreen>;

export default meta;

type Story = StoryObj<typeof meta>;

const WAIT = { timeout: 15_000 } as const;

/** Two-factor is set up: this sign-in only has to show a code. */
export const EnterCode: Story = {
    parameters: handlersFor(refused("two_factor")),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("button", { name: "Confirm code" }, WAIT);
    },
};

/** The organization wants its own single sign-on: one button to it. */
export const SingleSignOn: Story = {
    parameters: handlersFor(
        lunora(getMySignInStanding, {
            address: "198.51.100.24",
            email: "ada@example.com",
            hasPassword: true,
            refusals: [{ organizationId: ORGANIZATION.id, organizationName: ORGANIZATION.name, providerId: "org-sso-acme", reason: "sso" }],
            twoFactorEnabled: true,
        }),
    ),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("button", { name: "Continue to sign-in" }, WAIT);
    },
};

/** Outside the organization's network. */
export const OtherNetwork: Story = {
    parameters: handlersFor(refused("ip_address")),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("heading", { name: "Not from this network" }, WAIT);
    },
};

/** The same for an owner, who has a way in to correct the list. */
export const OtherNetworkAsOwner: Story = {
    parameters: handlersFor(
        lunora(getMySignInStanding, {
            address: "198.51.100.24",
            email: "ada@example.com",
            hasPassword: true,
            refusals: [{ acceptsSecondFactor: true, organizationId: ORGANIZATION.id, organizationName: ORGANIZATION.name, reason: "ip_address" }],
            twoFactorEnabled: true,
        }),
    ),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("button", { name: "Confirm code" }, WAIT);
    },
};

/** Signed in longer ago than the organization allows. */
export const TooLongAgo: Story = {
    parameters: handlersFor(refused("session_expired")),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("button", { name: "Sign in again" }, WAIT);
    },
};

/** No second factor yet, on an account with a password. */
export const SetUp: Story = {
    parameters: handlersFor(refused("two_factor_setup")),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByLabelText("Your password", {}, WAIT);
    },
};

/** The same for a person who signs in with a link or a Google account. */
export const SetUpWithoutPassword: Story = {
    parameters: handlersFor(refused("two_factor_setup", false)),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("button", { name: "Set up two-factor" }, WAIT);
    },
};

/** What is asked could not be read. */
export const CannotCheck: Story = {
    parameters: handlersFor(lunoraError(getMySignInStanding, "SERVICE_UNAVAILABLE", "Try again shortly", 503)),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("button", { name: "Try again" }, WAIT);
    },
};

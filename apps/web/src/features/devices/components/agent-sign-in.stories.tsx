import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";

import AgentSignIn from "./agent-sign-in";

type Answer = ReturnOf<typeof api.devices.auth.getAgentAuth>;

const METHODS = [
    { id: "device", kind: "agent" as const, name: "Device code", remote: true },
    { id: "browser", kind: "agent" as const, name: "Browser", remote: false },
    { id: "login", kind: "terminal" as const, name: "Login command", remote: false },
];

const agent = (state: "signed_in" | "signed_out") => {
    return { agentKey: "helper", agentLabel: "Helper", canSignOut: true, checkedAt: 1, methods: METHODS, state };
};

const answered = (fields: Partial<NonNullable<Answer>>) =>
    lunora(api.devices.auth.getAgentAuth, () => {
        return { agents: [agent("signed_out")], attempts: [], remoteAllowed: true, updateRequired: false, ...fields };
    });

const meta = {
    args: { device: { _id: "device-1", name: "Work laptop" }, online: true },
    component: AgentSignIn,
    parameters: {
        layout: "padded",
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures({ relayFlags: { agentSignInRelay: true } }), answered({})) } },
    },
    title: "Devices/Agent sign-in",
} satisfies Meta<typeof AgentSignIn>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Signed out: Check, and a sign-in only with the method the computer marked as startable from here. */
export const SignedOut: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Sign in with Device code" })).toBeVisible();
        await expect(canvas.queryByRole("button", { name: "Sign in with Browser" })).toBeNull();
        await expect(canvas.getByRole("button", { name: "Check" })).toBeVisible();
    },
};

/** A sign-in that waits: the page's host first, the link, the agent's own words with a Copy button, and Cancel. */
export const Waiting: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures({ relayFlags: { agentSignInRelay: true } }),
                    answered({
                        attempts: [
                            {
                                agentKey: "helper",
                                attemptId: "a1",
                                deadline: Date.now() + 600_000,
                                link: "https://login.example.com/device?state=demo",
                                message: "Open the page and enter this code: ABCD-1234",
                                methodName: "Device code",
                                revision: 2,
                                state: "waiting" as const,
                            },
                        ],
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/It opens login\.example\.com/u)).toBeVisible();
        await expect(canvas.getByRole("link", { name: "Open the sign-in page" })).toHaveAttribute("rel", "noopener noreferrer");
        await expect(canvas.getByRole("button", { name: "Copy" })).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Cancel" })).toBeVisible();
    },
};

/** Signed in: Sign out, and no sign-in button. */
export const SignedIn: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures({ relayFlags: { agentSignInRelay: true } }), answered({ agents: [agent("signed_in")] })) } },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Sign out" })).toBeVisible();
        await expect(canvas.queryByRole("button", { name: /Sign in with/u })).toBeNull();
    },
};

/** The computer's own switch is off: no rows, and where to turn it on. */
export const SwitchOff: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures({ relayFlags: { agentSignInRelay: true } }), answered({ remoteAllowed: false })) } },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/Let my other devices sign in coding agents on this computer/u)).toBeVisible();
        await expect(canvas.queryByRole("button", { name: "Check" })).toBeNull();
    },
};

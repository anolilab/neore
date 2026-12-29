import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { FC } from "react";
import { expect } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraHandlers } from "@/storybook/lunora";

import HostSignIn, { useHostSignIn } from "./host-sign-in";

type Answer = NonNullable<ReturnOf<typeof api.devices.auth.getAgentAuth>>;

const SEEN = Date.now();

const METHODS = [
    { id: "device", kind: "agent" as const, name: "Device code", remote: true },
    { id: "browser", kind: "agent" as const, name: "Browser", remote: false },
];

const answered = (fields: Partial<Answer>, agent: Partial<Answer["agents"][number]> = {}) =>
    lunora(api.devices.auth.getAgentAuth, () => {
        return {
            agents: [{ agentKey: "helper", agentLabel: "Helper", canSignOut: true, checkedAt: 10, methods: METHODS, state: "signed_out" as const, ...agent }],
            attempts: [],
            remoteAllowed: true,
            updateRequired: false,
            ...fields,
        };
    });

/** The card asks for the sign-in state last, after the session and the relay flag: three answers in a row, more than a `findBy` waits for on a slow machine. */
const signInStateRead = async () => await lunoraAnswered(api.devices.auth.getAgentAuth);

/** The card as the composer draws it for a signed-out agent: its sentence, then the flow or the one line of why there is none. */
const Card: FC<{ deviceId: string; deviceName: string }> = ({ deviceId, deviceName }) => {
    const view = useHostSignIn({ agentKey: "helper", deviceId, deviceName, since: 5 });

    return (
        <div className="space-y-2">
            <p className="text-muted-foreground text-sm" role="status">
                {view.kind === "flow"
                    ? `Helper is signed out on ${deviceName}.`
                    : `Helper is signed out on ${deviceName}. Open Neore on that computer and sign in under Devices.`}
            </p>
            <HostSignIn deviceId={deviceId} deviceName={deviceName} lastSeenAt={SEEN} view={view} />
        </div>
    );
};

const meta = {
    args: { deviceId: "device-1", deviceName: "Work laptop" },
    component: Card,
    decorators: [
        (Story) => (
            <div className="w-[34rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: {
        layout: "centered",
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures({ relayFlags: { agentSignInRelay: true } }), answered({})) } },
    },
    title: "Chat/Host sign-in card",
} satisfies Meta<typeof Card>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Signed out, and the computer allows a sign-in with a method that sends a link: the sentence and the button, no pointer to the computer. */
export const SignedOut: Story = {
    play: async ({ canvas }) => {
        await signInStateRead();
        await expect(await canvas.findByRole("button", { name: "Sign in with Device code" })).toBeVisible();
        await expect(canvas.queryByRole("button", { name: "Sign in with Browser" })).toBeNull();
        await expect(canvas.queryByText(/sign in under Devices/u)).toBeNull();
    },
};

/** The sign-in waits: the page's host first, the link (a new tab), the agent's words with Copy, and Cancel. */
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
        await signInStateRead();
        await expect(await canvas.findByText(/It opens login\.example\.com/u)).toBeVisible();
        await expect(canvas.getByRole("link", { name: "Open the sign-in page" })).toHaveAttribute("target", "_blank");
        await expect(canvas.getByRole("button", { name: "Cancel" })).toBeVisible();
    },
};

/** The computer's own switch is off: the old sentence stays, with where to turn the switch on. */
export const SwitchOff: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures({ relayFlags: { agentSignInRelay: true } }), answered({ remoteAllowed: false })) } },
    },
    play: async ({ canvas }) => {
        await signInStateRead();
        await expect(await canvas.findByText(/turn on "Let my other devices sign in coding agents on this computer"/u)).toBeVisible();
        await expect(canvas.queryByRole("button", { name: /Sign in with|Check/u })).toBeNull();
    },
};

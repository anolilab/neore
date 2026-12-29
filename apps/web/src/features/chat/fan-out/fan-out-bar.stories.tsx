import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, within } from "storybook/test";

import { ago, MINUTE } from "@/storybook/clock";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraHandlers } from "@/storybook/lunora";

import { currentAccount } from "../thread/account-identity";
import FanOutBar from "./fan-out-bar";
import type { FanOutPick } from "./fan-out-store";
import { useFanOutStore } from "./fan-out-store";

type Device = ReturnOf<typeof api.devices.functions.listDevices>[number];
type Offer = NonNullable<Device["acpOffers"]>[number];

const AGENTS = ["Claude Code", "Codex", "Gemini CLI", "OpenCode"];

const offers = (folderLabel: string, agents: ReadonlyArray<string>, extra: Partial<Offer> = {}): Offer[] =>
    agents.map((agentLabel) => {
        return { agentKey: agentLabel, agentLabel, folderId: folderLabel, folderLabel, ...extra };
    });

const laptop = (acpOffers: Offer[], extra: Partial<Device> = {}): Device => {
    return {
        _id: "device_laptop",
        acpOffers,
        createdAt: ago(60 * 24 * 60 * MINUTE),
        lastSeenAt: ago(0),
        name: "Ada's MacBook Pro",
        platform: "macos",
        toolNames: [],
        updateRequired: false,
        ...extra,
    };
};

const withDevices = (...devices: Device[]) => {
    return { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), lunora(api.devices.functions.listDevices, devices)) } } };
};

const pickOf = (agents: ReadonlyArray<string>): FanOutPick => {
    return {
        account: currentAccount(),
        agents: agents.map((agentLabel) => {
            return { agentKey: agentLabel, agentLabel };
        }),
        deviceId: "device_laptop",
        deviceName: "Ada's MacBook Pro",
        folderId: "web-app",
        folderLabel: "web-app",
    };
};

/** What stands above the new chat's message box once its message goes to several coding agents, and the dialog they are chosen in. */
const meta = {
    args: { onClosed: () => {}, pick: undefined, projectId: undefined },
    beforeEach: () => {
        useFanOutStore.setState({ active: undefined, attempt: undefined, isPicking: false, pick: undefined });
    },
    component: FanOutBar,
    decorators: [
        (Story) => (
            <div className="mx-auto max-w-3xl p-4">
                <Story />
            </div>
        ),
    ],
    parameters: withDevices(laptop(offers("web-app", AGENTS, { worktreesLeft: 7 }))),
    title: "Chat/Several agents",
} satisfies Meta<typeof FanOutBar>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Chosen: Story = {
    args: { pick: pickOf(["Claude Code", "Codex"]) },
    play: async ({ canvasElement }) => {
        await expect(within(canvasElement).getByRole("group", { name: "Agents this message goes to" })).toHaveTextContent("Claude Code and Codex");
    },
};

export const Starting: Story = {
    args: { pick: pickOf(["Claude Code", "Codex", "Gemini CLI"]) },
    beforeEach: () => {
        useFanOutStore.setState({ active: { agentLabel: "Codex", at: 2, of: 3 } });
    },
    play: async ({ canvasElement }) => {
        await expect(within(canvasElement).getByRole("status")).toHaveTextContent("Starting Codex, 2 of 3");
        await expect(within(canvasElement).getByRole("button", { name: "Change agents" })).toBeDisabled();
    },
};

const opensDialog = (): void => {
    useFanOutStore.setState({ isPicking: true });
};

export const Choosing: Story = {
    beforeEach: opensDialog,
    play: async () => {
        await lunoraAnswered(api.devices.functions.listDevices);
        await userEvent.click(await screen.findByRole("checkbox", { name: "Claude Code" }));
        await userEvent.click(await screen.findByRole("checkbox", { name: "Codex" }));
        await expect(screen.getByRole("button", { name: "Use these agents" })).toBeEnabled();
    },
};

export const WorktreesOff: Story = {
    beforeEach: opensDialog,
    parameters: withDevices(laptop(offers("web-app", AGENTS, { worktreeRefusal: "worktrees_off" }))),
    play: async () => {
        await lunoraAnswered(api.devices.functions.listDevices);
        await expect(await screen.findByText(/Worktrees are off for that folder/u)).toBeInTheDocument();
        await expect(screen.getByRole("button", { name: "Use these agents" })).toBeDisabled();
    },
};

export const FewWorktreesLeft: Story = {
    beforeEach: opensDialog,
    parameters: withDevices(laptop(offers("web-app", AGENTS, { worktreesLeft: 1 }))),
    play: async () => {
        await lunoraAnswered(api.devices.functions.listDevices);
        await expect(await screen.findByText(/room for 1 more worktree/u)).toBeInTheDocument();
    },
};

/** A computer that says it is low on memory: said before several agents are started on it. */
export const BusyComputer: Story = {
    beforeEach: opensDialog,
    parameters: withDevices(
        laptop(offers("web-app", AGENTS), { load: { highCpu: false, lowDisk: false, lowMemory: true, reportedAt: ago(0) } }),
        laptop(offers("a-folder-with-a-very-long-name-that-does-not-fit-on-one-line-of-a-phone", ["Claude Code"]), { _id: "device_old", name: "Workstation" }),
    ),
    play: async () => {
        await lunoraAnswered(api.devices.functions.listDevices);

        const said = await screen.findAllByText(/low on memory/u);

        await expect(said.length).toBeGreaterThan(0);
    },
};

export const NoComputer: Story = {
    beforeEach: opensDialog,
    parameters: withDevices(),
    play: async () => {
        await lunoraAnswered(api.devices.functions.listDevices);
        await expect(await screen.findByText(/No coding agent is approved on an online computer/u)).toBeInTheDocument();
    },
};

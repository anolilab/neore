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

type Models = ReturnOf<typeof api.acp.fan_out.listAgentModels>;

/** One agent that has run there, one that has not, one that offers none. */
const MODELS: Models = [
    {
        agentKey: "Claude Code",
        models: ["Opus 5", "Sonnet 5", "Haiku 4.5"].map((name) => {
            return { name, value: name };
        }),
        optionId: "model",
        reportedAt: ago(20 * 24 * 60 * MINUTE),
    },
    { agentKey: "Codex", models: [], reason: "never_ran" },
    { agentKey: "Gemini CLI", models: [], reason: "no_choice" },
];

const withModels = (models: Models, ...devices: Device[]) => {
    return {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...userFixtures(), lunora(api.devices.functions.listDevices, devices), lunora(api.acp.fan_out.listAgentModels, models)),
            },
        },
    };
};

const withDevices = (...devices: Device[]) => withModels([], ...devices);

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

export const TwoModelsOfOneAgent: Story = {
    args: {
        pick: {
            ...pickOf([]),
            agents: ["Opus 5", "Sonnet 5"].map((name) => {
                return { agentKey: "Claude Code", agentLabel: "Claude Code", model: { name, optionId: "model", valueId: name } };
            }),
        },
    },
    play: async ({ canvasElement }) => {
        await expect(within(canvasElement).getByRole("group", { name: "Agents this message goes to" })).toHaveTextContent(
            "Claude Code (Opus 5) and Claude Code (Sonnet 5)",
        );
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

/** One agent on two of its models: the list says how old it is, and an agent without one says why. */
export const ChoosingModels: Story = {
    beforeEach: opensDialog,
    parameters: withModels(MODELS, laptop(offers("web-app", ["Claude Code", "Codex", "Gemini CLI"], { worktreesLeft: 7 }))),
    play: async () => {
        await lunoraAnswered(api.acp.fan_out.listAgentModels);
        await userEvent.click(await screen.findByRole("button", { name: "Choose models of Claude Code" }));
        await userEvent.click(await screen.findByRole("checkbox", { name: "Opus 5" }));
        await userEvent.click(await screen.findByRole("checkbox", { name: "Sonnet 5" }));
        await expect(screen.getByRole("button", { name: "Use these agents" })).toBeEnabled();
        await expect(screen.getByText(/Codex has not run on that computer/u)).toBeInTheDocument();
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

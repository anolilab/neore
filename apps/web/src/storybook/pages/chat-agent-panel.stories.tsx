import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";

import { useAsideStore } from "@/features/chat/aside/aside-store";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { HostWorktreeInfo } from "@/features/chat/host/host-worktree";
import { Route as ThreadRoute } from "@/routes/(chat)/chat/$threadId";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import { ago, HOUR, MINUTE } from "@/storybook/clock";
import { SEVERAL_FILES } from "@/storybook/fixtures/agent-review";
import { chatFixtures, thread, THREAD_IDS, userMessage } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers, lunoraIdle } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { animationsEnded, exitAnimationEnded, expectInPage, PHONE } from "@/storybook/play";

// Page data arrives after the route loads; under a loaded machine that can outlast the 1 s default of `find*`.
const PAGE_WAIT = { timeout: 15_000 } as const;

const DEVICE_ID = "device_nova";

const CHAT = [userMessage("Round invoices once, at the end, and check every currency.", 2), SEVERAL_FILES];

const ROUND_BRANCH: HostWorktreeInfo = { branch: "billing/round-once", state: "active" };

interface PanelOptions {
    branch?: HostWorktreeInfo;
    /** The agent's turn is running. */
    isRunning?: boolean;
    messages?: Parameters<typeof userMessage>[0] extends string ? typeof CHAT : never;
    /** The reader is someone the chat is shared with: the server answers them no session. */
    reader?: boolean;
}

/** A chat with a coding agent on the computer "nova", as the panel's owner or a reader reads it. */
const panelParameters = ({ branch, isRunning = false, messages = CHAT, reader = false }: PanelOptions = {}): NonNullable<Story["parameters"]> => {
    return {
        // The box is what these stories are about. The computer chat's composer gives its textarea role="combobox", which axe rejects; that
        // is the composer's and predates them.
        a11y: { context: { include: ['[data-slot="thread-context"]'] } },
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        messages,
                        permission: reader ? "read" : "admin",
                        thread: thread({ _id: THREAD_IDS.main, runner: "host", title: "Refactor the billing worker" } as Parameters<typeof thread>[0]),
                    }),
                    ...(reader ? [lunora(api.chat.sharing.getThreadAccess, { isOwner: false, isPublic: false, permission: "read" as const, users: [] })] : []),
                    lunora(
                        api.acp.functions.getHostSession,
                        reader
                            ? null
                            : ({
                                  _id: "acp_session_1",
                                  agentKey: "claude",
                                  agentLabel: "Claude Code",
                                  createdAt: ago(HOUR),
                                  deviceId: DEVICE_ID,
                                  folderLabel: "~/Projects/billing",
                                  status: "idle",
                                  threadId: THREAD_IDS.main,
                                  ...(isRunning && { liveStreamId: "stream_billing" }),
                                  ...(branch && { worktree: branch }),
                              } as never),
                    ),
                    lunora(api.devices.functions.listDevices, [{ _id: DEVICE_ID, name: "nova" }] as unknown as ReturnOf<
                        typeof api.devices.functions.listDevices
                    >),
                    lunora(api.source_control.pr_thread_attach.listForThread, [
                        {
                            baseBranch: "main",
                            createdAt: ago(20 * MINUTE),
                            headBranch: "billing/round-once",
                            kind: "opened",
                            number: 214,
                            repository: "acme/billing",
                            requestNoun: "pull request",
                            threadId: THREAD_IDS.main,
                            title: "Round invoices once",
                            url: "https://github.com/acme/billing/pull/214",
                        },
                    ]),
                    lunora(api.source_control.pr_status.getPullRequestStatus, {
                        baseBranch: "main",
                        changeRequests: [],
                        changeRequestsMore: 0,
                        conflicting: false,
                        failingChecks: [],
                        failingChecksMore: 0,
                        headBranch: "billing/round-once",
                        headSha: "9f2c1d7e4b6a8c0d1e2f3a4b5c6d7e8f9a0b1c2d",
                        hostLabel: "GitHub",
                        mergeUnknown: false,
                        number: 214,
                        repository: "acme/billing",
                        requestNoun: "pull request",
                        state: "open",
                        status: "ok",
                        title: "Round invoices once",
                        unlistedChecks: 0,
                        unresolvedDiscussions: [],
                        unresolvedDiscussionsMore: 0,
                        unresolvedDiscussionsUnread: false,
                        url: "https://github.com/acme/billing/pull/214",
                    }),
                    lunora(api.source_control.functions.getPullRequest, { status: "not_connected" }),
                    lunora(api.source_control.issue_threads.listForThread, []),
                    lunora(api.acp.functions.getThreadCapabilities, null),
                    lunora(api.acp.handoff.getHandoffWork, null),
                    lunora(api.chat.composite.getResumableThreadIds, { complete: true, threadIds: [] }),
                    lunora(api.chat.sharing.listThreadsSharedWithMe, { continueCursor: null, isDone: true, page: [] }),
                ),
            },
        },
    };
};

/** Makes the page run in the desktop app on "nova", whose shell has heard what is left of Claude Code's plan. */
const inDesktopApp = (): (() => void) => {
    const page = globalThis as { neoreNative?: unknown };

    page.neoreNative = {
        agentQuotas: async () => [
            {
                agentKey: "claude",
                agentLabel: "Claude Code",
                at: ago(12 * MINUTE),
                id: '[null,"claude"]',
                pools: [
                    {
                        id: "plan",
                        meters: [
                            { id: "five_hour", status: "ok", usedPercent: 38, windowMs: 5 * HOUR },
                            { id: "seven_day", status: "ok", usedPercent: 19, windowMs: 7 * 24 * HOUR },
                        ],
                    },
                ],
            },
        ],
        capabilities: ["agent-quotas", "device"],
        device: {
            execute: async () => {},
            status: async () => {
                return { deviceId: DEVICE_ID, hosts: [], platform: "linux" };
            },
        },
        notify: async () => {},
        onCompose: () => () => {},
        takePendingCompose: async () => {},
    };

    return () => {
        delete page.neoreNative;
    };
};

const askedAbout = (...questions: string[]) => {
    useAsideStore.setState({ byThread: {} });

    for (const [index, question] of questions.entries()) {
        useAsideStore.getState().add(THREAD_IDS.main, { answer: "Once at the end.", id: `aside_${String(index)}`, question, status: "answered" });
    }
};

/** Opens the details panel and waits for the context box. Its button is in the header, and on a phone under "More actions". */
const openContext = async (canvasElement: HTMLElement): Promise<HTMLElement> => {
    const body = within(canvasElement.ownerDocument.body);
    // A closed panel keeps its box in the page, so the box being there does not say it is open. The sidebar marks its state on its root.
    const isOpen = () => canvasElement.querySelector<HTMLElement>(":scope [data-sidebar-right-wrapper] [data-state]")?.dataset["state"] === "expanded";
    const toggle = () => body.queryByRole("button", { name: "Toggle chat details" });
    // The header fills in once the chat has loaded; a phone's has "More actions" in place of the button. A phone's sheet that is already
    // open hides the header behind it.
    const found = await waitFor(() => {
        const sheet = body.queryByRole("dialog");
        const element = toggle() ?? body.queryAllByRole("button", { name: "More actions" })[0];

        if (!element && !(sheet && within(sheet).queryByRole("region", { name: "Context" }))) {
            throw new Error("The page is not there yet");
        }

        return element;
    }, PAGE_WAIT);

    if (found && found !== toggle()) {
        await userEvent.click(found);
        await userEvent.click(await body.findByRole("button", { name: "Toggle chat details" }, PAGE_WAIT));
    } else if (found && !isOpen()) {
        await userEvent.click(found);
    }

    const box = await body.findByRole("region", { name: "Context" }, PAGE_WAIT);

    await lunoraIdle();
    // The panel slides in: what is measured or clicked in it must stand still.
    await waitFor(() => expect(box.getBoundingClientRect().right).toBeLessThanOrEqual(canvasElement.ownerDocument.documentElement.clientWidth), PAGE_WAIT);

    return box;
};

/** The right panel of a chat with a coding agent on a paired computer: its branch, its latest changes, side questions and plan. */
const meta = {
    args: {
        levels: [
            { id: "/(chat)", route: ChatLayoutRoute },
            { path: "chat/$threadId", route: ThreadRoute },
        ],
        url: `/chat/${THREAD_IDS.main}`,
    },
    beforeEach: () => {
        useChatUIStore.setState({ activeRightSidebarTab: "summary" });
        askedAbout();

        return () => askedAbout();
    },
    component: StoryPage,
    parameters: { layout: "fullscreen" },
    title: "Pages/Chat agent panel",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** In the desktop app while a turn runs: every row that has something to say, and a side question that opens in the Ask tab. */
export const AgentRunning: Story = {
    beforeEach: () => {
        askedAbout("Why round at the end?");

        return inDesktopApp();
    },
    parameters: panelParameters({ branch: ROUND_BRANCH, isRunning: true }),
    play: async ({ canvasElement }) => {
        const box = within(await openContext(canvasElement));

        await expect(await box.findByText("In progress", undefined, PAGE_WAIT)).toBeVisible();
        await expect(await box.findByRole("button", { name: "billing/round-once" }, PAGE_WAIT)).toBeVisible();
        await expect(box.getByText("Latest changes")).toBeVisible();
        await expect(await box.findByRole("meter", { name: "Session" }, PAGE_WAIT)).toHaveAttribute("aria-valuetext", "62% left");

        await userEvent.click(box.getByRole("button", { name: "Why round at the end?" }));

        await waitFor(() => expect(canvasElement.ownerDocument.activeElement).toHaveAttribute("data-aside-entry-id", "aside_0"), PAGE_WAIT);
        // Back to the box, which is what the story shows.
        useChatUIStore.setState({ activeRightSidebarTab: "summary" });
    },
};

/** After the turn: "Open diff" opens the same view as the button under the reply, and closing it returns to the panel. */
export const AgentFinished: Story = {
    beforeEach: () => {
        askedAbout("Why round at the end?");

        return inDesktopApp();
    },
    parameters: panelParameters({ branch: ROUND_BRANCH }),
    play: async ({ canvasElement }) => {
        const body = within(canvasElement.ownerDocument.body);
        const box = within(await openContext(canvasElement));

        await expect(await box.findByRole("meter", { name: "Week" }, PAGE_WAIT)).toBeVisible();

        const open = await box.findByRole("button", { name: "Open diff" }, PAGE_WAIT);

        await userEvent.click(open);

        const dialog = await body.findByRole("dialog", { name: "Changes in this turn" }, PAGE_WAIT);

        await animationsEnded(dialog);
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(open).toHaveFocus(), PAGE_WAIT);
    },
};

/** In a browser, with no worktree, no changes and no side question: the new rows are not drawn. */
export const NothingNewToSay: Story = {
    parameters: panelParameters({ messages: [CHAT[0] as (typeof CHAT)[number]] }),
    play: async ({ canvasElement }) => {
        const box = within(await openContext(canvasElement));

        await expect(await box.findByText("nova", undefined, PAGE_WAIT)).toBeVisible();

        for (const label of ["Branch", "Latest changes", "Side questions", "Left on your agent's plan"]) {
            await expect(box.queryByText(label)).toBeNull();
        }
    },
};

const LONG_BRANCH = "neore/round-every-invoice-total-once-at-the-very-end-and-check-each-currency-against-the-payment-provider";
const LONG_QUESTION = "Why do we round the total at the end and not each line, when the payment provider rounds every line it is sent?";

/** Long names are cut at the panel's edge; the branch is whole in its popup, and a question in the Ask tab. */
export const LongNames: Story = {
    beforeEach: () => {
        askedAbout("First?", "Second?", "Third?", LONG_QUESTION);

        return inDesktopApp();
    },
    parameters: panelParameters({ branch: { branch: LONG_BRANCH, state: "kept" } }),
    play: async ({ canvasElement }) => {
        const region = await openContext(canvasElement);
        const box = within(region);

        await expectInPage(await box.findByRole("button", { name: LONG_BRANCH }, PAGE_WAIT));
        await expectInPage(box.getByRole("button", { name: LONG_QUESTION }));
        await expect(box.getByRole("button", { name: "Show all (4)" })).toBeVisible();
        await expect(region.scrollWidth).toBeLessThanOrEqual(region.clientWidth);
    },
};

/** Someone the chat is shared with: nothing of the owner's computer is in the box. */
export const SharedReader: Story = {
    beforeEach: inDesktopApp,
    parameters: panelParameters({ reader: true }),
    play: async ({ canvasElement }) => {
        const box = within(await openContext(canvasElement));

        for (const label of ["Computer", "Branch", "Latest changes", "Side questions", "Left on your agent's plan"]) {
            await expect(box.queryByText(label)).toBeNull();
        }
    },
};

/** On a phone the panel is a sheet: the diff opens above it, and closing it leaves the sheet open with the button focused. */
export const Phone: Story = {
    ...PHONE,
    beforeEach: () => {
        askedAbout("Why round at the end?");

        return inDesktopApp();
    },
    parameters: panelParameters({ branch: ROUND_BRANCH }),
    play: async ({ canvasElement }) => {
        const body = within(canvasElement.ownerDocument.body);
        const box = within(await openContext(canvasElement));
        const open = await box.findByRole("button", { name: "Open diff" }, PAGE_WAIT);

        await expectInPage(await box.findByRole("button", { name: "billing/round-once" }, PAGE_WAIT));
        await expectInPage(open);
        await userEvent.click(open);

        const dialog = await body.findByRole("dialog", { name: "Changes in this turn" }, PAGE_WAIT);

        await animationsEnded(dialog);

        // On top of the sheet: what stands at the middle of the diff's dialog is the dialog itself.
        const { height, left, top, width } = dialog.getBoundingClientRect();

        await expect(dialog.contains(canvasElement.ownerDocument.elementFromPoint(left + width / 2, top + height / 2))).toBe(true);
        await userEvent.keyboard("{Escape}");
        // Only once the dialog is gone does it say that the sheet stayed.
        await exitAnimationEnded(dialog);
        await waitFor(() => expect(open).toHaveFocus(), PAGE_WAIT);
        await expect(box.getByText("Latest changes")).toBeVisible();
    },
};

import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, waitFor, within } from "storybook/test";

import { handOffTask, readTaskHandOff, takeTaskHandOff } from "@/features/tasks/lib/task-hand-off";
import { Route as ShortcutRoute } from "@/routes/_shortcut";
import { Route as CodeRoute } from "@/routes/_shortcut/code/index";
import { Route as DevelopRoute } from "@/routes/_shortcut/develop/index";
import { Route as EvalsRoute } from "@/routes/_shortcut/evals";
import { Route as PagesRoute } from "@/routes/_shortcut/pages";
import { Route as PagesIndexRoute } from "@/routes/_shortcut/pages/index";
import { Route as PromptsRoute } from "@/routes/_shortcut/prompts";
import { Route as SkillsRoute } from "@/routes/_shortcut/skills";
import { Route as TasksRoute } from "@/routes/_shortcut/tasks";
import { Route as VaultRoute } from "@/routes/_shortcut/vault";
import { Route as WorkflowGalleryRoute } from "@/routes/(chat)/workflow/gallery";
import { Route as WorkflowIndexRoute } from "@/routes/(chat)/workflow/index";
import { Route as WorkflowLayoutRoute } from "@/routes/(chat)/workflow/route";
import { Route as DashboardIndexRoute } from "@/routes/dashboard/index";
import { Route as DashboardRoute } from "@/routes/dashboard/route";
import { chatFixtures } from "@/storybook/fixtures/chat";
import { evalsFixtures, homeFixtures, promptsFixtures, skillsFixtures, tasksFixtures, vaultFixtures } from "@/storybook/fixtures/library";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { codeFixtures, developFixtures, DEVICES, DEVICES_WITH_AGENT, pagesFixtures, workflowFixtures } from "@/storybook/fixtures/workspace";
import { lunoraHandlers, lunoraIdle } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { animationsEnded, exitAnimationEnded, expectInPage, PHONE } from "@/storybook/play";

// A page loads its route chunk, then its data; with four browser projects running at once that can outlast a few seconds.
const PAGE_WAIT = { timeout: 15_000 } as const;

const handlers = (...fixtures: ReturnType<typeof userFixtures>) => {
    return { gateway: gatewayModelsHandler(), lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...fixtures) };
};

/**
 * The signed-in pages that are not chat or settings, populated: home, skills, prompts, tasks, the vault, evals and the rest
 * of the app's library pages. Each story mounts the real layout routes and the page.
 */
const meta = {
    args: { levels: [], url: "/dashboard" },
    component: StoryPage,
    parameters: { layout: "fullscreen", msw: { handlers: handlers() } },
    title: "Pages/App pages",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

const SHORTCUT = { id: "/_shortcut", route: ShortcutRoute } as const;

const HOME_LEVELS = [
    { path: "dashboard", route: DashboardRoute },
    { path: "/", route: DashboardIndexRoute },
] as const;

export const Home: Story = {
    args: { levels: HOME_LEVELS, url: "/dashboard" },
    parameters: { msw: { handlers: handlers(...homeFixtures()) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { name: /^Needs you/u }, PAGE_WAIT)).toBeVisible();
    },
};

export const HomeQuiet: Story = {
    args: { levels: HOME_LEVELS, url: "/dashboard" },
    parameters: {
        msw: {
            handlers: handlers(
                ...homeFixtures({ approvals: [], codingAgents: [], notifications: [], recentThreads: [], reviews: [], runningTasks: [], unreadCount: 0 }),
            ),
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Nothing is waiting on you.", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const Skills: Story = {
    args: { levels: [SHORTCUT, { path: "skills", route: SkillsRoute }], url: "/skills" },
    parameters: { msw: { handlers: handlers(...skillsFixtures()) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Weekly update", undefined, PAGE_WAIT)).toBeVisible();
        // Its tab in the Library's row is marked.
        await expect(canvas.getByRole("link", { name: "Skills" })).toHaveAttribute("aria-current", "page");
    },
};

export const SkillsEmpty: Story = {
    args: { levels: [SHORTCUT, { path: "skills", route: SkillsRoute }], url: "/skills" },
    parameters: { msw: { handlers: handlers(...skillsFixtures({ skills: [] })) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("No skills yet", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const SkillsEmptyPhone: Story = {
    ...SkillsEmpty,
    ...PHONE,
    play: async ({ canvas }) => {
        await expectInPage(await canvas.findByRole("button", { name: "Create Skill" }, PAGE_WAIT));

        for (const name of ["Build with AI", "Import", "Import bundle", "Export bundle"]) {
            await expectInPage(canvas.getByRole("button", { name }));
        }
    },
};

/** On a phone the menu button counts the unread notifications; the menu lists them in a sheet, and closing that gives the focus back. */
export const PhoneNotifications: Story = {
    ...Skills,
    ...PHONE,
    play: async ({ canvas, canvasElement, userEvent }) => {
        const button = await canvas.findByRole("button", { name: "Open menu. Notifications, 1 unread" }, PAGE_WAIT);

        await expectInPage(button);
        // Words come to a region that is on the page, not in the rail a phone hides.
        await expect(canvasElement.querySelector(":scope #sidebar-shortcut [role=status]")).toBeNull();
        await userEvent.click(button);

        const sidebar = await screen.findByRole("dialog", { name: "Sidebar" }, PAGE_WAIT);
        const menu = within(sidebar);

        await userEvent.click(await menu.findByRole("button", { name: "Notifications, 1 unread" }, PAGE_WAIT));

        const sheet = await screen.findByRole("dialog", { name: "Notifications" }, PAGE_WAIT);

        await exitAnimationEnded(sidebar);
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Sidebar" })).toBeNull());
        await waitFor(() => expect(sheet.contains(document.activeElement)).toBe(true));
        await animationsEnded(sheet);

        for (const name of [/Deploy the preview/u, "Open home"]) {
            await expectInPage(within(sheet).getByRole("link", { name }));
        }

        await expectInPage(within(sheet).getByRole("button", { name: "Mark all read" }));
        await userEvent.click(within(sheet).getByRole("button", { name: "Close" }));
        await exitAnimationEnded(sheet);
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await waitFor(() => expect(button).toHaveFocus());
    },
};

export const PhoneNothingUnread: Story = {
    ...Skills,
    ...PHONE,
    parameters: { msw: { handlers: handlers(...skillsFixtures(), ...shellFixtures({ unread: false })) } },
    play: async ({ canvas, userEvent }) => {
        await expect(await canvas.findByText("Weekly update", undefined, PAGE_WAIT)).toBeVisible();
        await lunoraIdle();
        await userEvent.click(canvas.getByRole("button", { name: "Open menu" }));

        const menu = within(await screen.findByRole("dialog", { name: "Sidebar" }, PAGE_WAIT));

        await userEvent.click(await menu.findByRole("button", { name: "Notifications" }, PAGE_WAIT));

        const sheet = await screen.findByRole("dialog", { name: "Notifications" }, PAGE_WAIT);

        await animationsEnded(sheet);
        await expect(within(sheet).getByText("You're all caught up.")).toBeVisible();
        // The sheet's state outlives the story: left open, it would cover the next one.
        await userEvent.click(within(sheet).getByRole("button", { name: "Close" }));
        await exitAnimationEnded(sheet);
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    },
};

export const SkillsMarketplace: Story = {
    args: { levels: [SHORTCUT, { path: "skills", route: SkillsRoute }], url: "/skills" },
    parameters: { msw: { handlers: handlers(...skillsFixtures()) } },
    play: async ({ canvas, userEvent }) => {
        await userEvent.click(await canvas.findByRole("tab", { name: "Marketplace" }, PAGE_WAIT));
        await expect(await canvas.findByText("Meeting minutes", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const Prompts: Story = {
    args: { levels: [SHORTCUT, { path: "prompts", route: PromptsRoute }], url: "/prompts" },
    parameters: { msw: { handlers: handlers(...promptsFixtures()) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Careful editor", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const PromptsPhone: Story = {
    ...Prompts,
    ...PHONE,
    play: async ({ canvas, userEvent }) => {
        await expectInPage(await canvas.findByRole("button", { name: "New Prompt" }, PAGE_WAIT));

        // Choosing prompts makes the row longer and adds a second one.
        await userEvent.click(canvas.getByRole("button", { name: "Select" }));
        await userEvent.click(await canvas.findByRole("checkbox", { name: "Careful editor" }));

        for (const name of ["New Prompt", "Cancel Selection", "Delete Selected", "Clear Selection"]) {
            await expectInPage(await canvas.findByRole("button", { name }));
        }

        await userEvent.click(canvas.getByRole("button", { name: "Clear Selection" }));
        await expect(canvas.queryByRole("button", { name: "Delete Selected" })).toBeNull();
    },
};

export const PromptsEmpty: Story = {
    args: { levels: [SHORTCUT, { path: "prompts", route: PromptsRoute }], url: "/prompts" },
    parameters: { msw: { handlers: handlers(...promptsFixtures([])) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("No prompts yet", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const Tasks: Story = {
    args: { levels: [SHORTCUT, { path: "tasks", route: TasksRoute }], url: "/tasks" },
    parameters: { msw: { handlers: handlers(...tasksFixtures()) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Review the pricing page copy", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** A task described on the main page before signing up waits here as a filled-in form, once. */
export const TaskFromMainPage: Story = {
    args: { levels: [SHORTCUT, { path: "tasks", route: TasksRoute }], url: "/tasks" },
    beforeEach: () => {
        handOffTask({ cronExpression: "0 2 * * *", instructions: "Read the new support tickets and write a summary", timezone: "Asia/Tokyo" });

        return () => {
            takeTaskHandOff();
        };
    },
    parameters: { msw: { handlers: handlers(...tasksFixtures({ goals: [], tasks: [] })) } },
    play: async () => {
        const form = within(await screen.findByRole("dialog", { name: "New task" }, PAGE_WAIT));

        await expect(form.getAllByDisplayValue("Read the new support tickets and write a summary")).toHaveLength(2);
        await waitFor(() => expect(form.getByText(/^Next run: /u)).toBeVisible());
        await expect(form.getByDisplayValue("Asia/Tokyo")).toBeVisible();
        await expect(takeTaskHandOff()).toBeUndefined();
    },
};

/** A guest cannot save a task: theirs stays, and the page says what it needs. */
export const TaskWaitsForAccount: Story = {
    ...TaskFromMainPage,
    parameters: { ...TaskFromMainPage.parameters, persona: "guest" },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Your task is waiting", undefined, PAGE_WAIT)).toBeVisible();
        await expect(screen.queryByRole("dialog")).toBeNull();
        await expect(readTaskHandOff()).toBeDefined();
    },
};

export const TasksEmpty: Story = {
    args: { levels: [SHORTCUT, { path: "tasks", route: TasksRoute }], url: "/tasks" },
    parameters: { msw: { handlers: handlers(...tasksFixtures({ goals: [], tasks: [] })) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("No tasks yet", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const Vault: Story = {
    args: { levels: [SHORTCUT, { path: "vault", route: VaultRoute }], url: "/vault" },
    parameters: { msw: { handlers: handlers(...vaultFixtures()) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("launch-plan.pdf", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** The rail's five places, the Library's tabs, and on a phone the menu that has the same places over the chats. */
export const VaultPlaces: Story = {
    args: { levels: [SHORTCUT, { path: "vault", route: VaultRoute }], url: "/vault" },
    parameters: { msw: { handlers: handlers(...vaultFixtures()) } },
    play: async ({ canvas, canvasElement, userEvent }) => {
        const tabs = await canvas.findByRole("navigation", { name: "Library" }, PAGE_WAIT);

        await expect(
            within(tabs)
                .getAllByRole("link")
                .map((link) => link.textContent),
        ).toEqual(["Prompts", "Skills", "Pages", "Vault"]);
        await expect(within(tabs).getByRole("link", { name: "Vault" })).toHaveAttribute("aria-current", "page");

        const places = ["Home", "Chat", "Tasks", "Library", "Develop"];

        if (!globalThis.matchMedia("(max-width: 767px)").matches) {
            const rail = canvasElement.querySelector<HTMLElement>(":scope #sidebar-shortcut [data-rail-scroller]");

            await expect([...(rail?.querySelectorAll(":scope a") ?? [])].map((link) => link.textContent)).toEqual(places);
            await expect(canvas.queryByRole("button", { name: /^Open menu/u })).toBeNull();

            return;
        }

        await userEvent.click(canvas.getByRole("button", { name: /^Open menu/u }));

        const menu = await screen.findByRole("dialog", { name: "Sidebar" }, PAGE_WAIT);
        const list = await within(menu).findByRole("navigation", { name: "Places" }, PAGE_WAIT);

        // F6 stops at it.
        await expect(menu).toHaveAttribute("data-focus-area", "sidebar");

        await expect(
            within(list)
                .getAllByRole("link")
                .map((link) => link.textContent),
        ).toEqual(places);
        await expect(within(list).getByRole("link", { name: "Library" })).toHaveAttribute("aria-current", "page");
        // The chats are in it too, as in the chat's own menu.
        await expect(await within(menu).findByText("Weekly team update draft", undefined, PAGE_WAIT)).toBeVisible();

        await userEvent.click(within(list).getByRole("link", { name: "Library" }));
        await exitAnimationEnded(menu);
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Sidebar" })).toBeNull());
    },
};

export const VaultEmpty: Story = {
    args: { levels: [SHORTCUT, { path: "vault", route: VaultRoute }], url: "/vault" },
    parameters: { msw: { handlers: handlers(...vaultFixtures([])) } },
};

export const Evals: Story = {
    args: { levels: [SHORTCUT, { path: "evals", route: EvalsRoute }], url: "/evals" },
    parameters: { msw: { handlers: handlers(...evalsFixtures()) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findAllByText("Support answers", undefined, PAGE_WAIT)).not.toHaveLength(0);
    },
};

export const EvalsEmpty: Story = {
    args: { levels: [SHORTCUT, { path: "evals", route: EvalsRoute }], url: "/evals" },
    parameters: { msw: { handlers: handlers(...evalsFixtures([])) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("No datasets yet", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const Develop: Story = {
    args: { levels: [SHORTCUT, { path: "develop/", route: DevelopRoute }], url: "/develop?repository=acme%2Fstorefront&number=482" },
    parameters: { msw: { handlers: handlers(...developFixtures()) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findAllByText("Cache thread titles by owner so the sidebar stops refetching", undefined, PAGE_WAIT)).not.toHaveLength(0);
    },
};

export const DevelopNotConnected: Story = {
    args: { levels: [SHORTCUT, { path: "develop/", route: DevelopRoute }], url: "/develop" },
    parameters: { msw: { handlers: handlers(...developFixtures({ connected: false })) } },
};

export const DevelopEmptyInbox: Story = {
    args: { levels: [SHORTCUT, { path: "develop/", route: DevelopRoute }], url: "/develop" },
    parameters: { msw: { handlers: handlers(...developFixtures({ items: [] })) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Nothing waits for you", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const Pages: Story = {
    args: { levels: [SHORTCUT, { path: "pages", route: PagesRoute }, { path: "/", route: PagesIndexRoute }], url: "/pages" },
    parameters: { msw: { handlers: handlers(...pagesFixtures()) } },
    play: async ({ canvas }) => {
        // The page is in Favorites and in Private.
        await expect(await canvas.findAllByText("Launch plan", undefined, PAGE_WAIT)).toHaveLength(2);
    },
};

export const PagesEmpty: Story = {
    args: { levels: [SHORTCUT, { path: "pages", route: PagesRoute }, { path: "/", route: PagesIndexRoute }], url: "/pages" },
    parameters: { msw: { handlers: handlers(...pagesFixtures({ owned: [], shared: [] })) } },
};

/** The row of a setup step, found by its title. */
const setupRow = async (canvas: Pick<typeof screen, "findByText">, title: string) => {
    const label = await canvas.findByText(title, undefined, PAGE_WAIT);

    return label.closest("li");
};

const CODE_ARGS = { levels: [SHORTCUT, { path: "code/", route: CodeRoute }], url: "/code" } as const;

/** Every setup step is done or skipped: the main area is the plain "pick a host" state. */
export const Code: Story = {
    args: CODE_ARGS,
    parameters: {
        msw: { handlers: handlers(...codeFixtures(DEVICES_WITH_AGENT, { gitConnected: true }), ...userFixtures({ settings: { setupStepsSkipped: ["ssh"] } })) },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Studio MacBook", undefined, PAGE_WAIT)).toBeVisible();
        await expect(await canvas.findByText("Pick a host or a pull request", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** A computer is paired and the server step is skipped; the agent and the Git host are still open. */
export const CodePartlySetUp: Story = {
    args: CODE_ARGS,
    parameters: { msw: { handlers: handlers(...codeFixtures(DEVICES), ...userFixtures({ settings: { setupStepsSkipped: ["ssh"] } })) } },
    play: async ({ canvas }) => {
        // On a phone the host list comes first when a host exists, so the steps are in the page but behind it.
        await expect(await canvas.findByText("Coding setup", { ignore: "button, script, style" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(await setupRow(canvas, "Pair a computer")).toHaveTextContent("Done");
        await expect(await setupRow(canvas, "Add an SSH server")).toHaveTextContent("Skipped");
    },
};

/** Nothing paired, nothing skipped: the setup steps replace the "pick a host" message. */
export const CodeNoComputer: Story = {
    args: CODE_ARGS,
    parameters: { msw: { handlers: handlers(...codeFixtures([])) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Coding setup", { ignore: "button, script, style" }, PAGE_WAIT)).toBeVisible();
        // The host answers after the steps do.
        await waitFor(async () => expect(await setupRow(canvas, "Connect a Git host")).toHaveTextContent("To do"), PAGE_WAIT);
        await expect(canvas.queryByText("Pick a host or a pull request")).toBeNull();
    },
};

const WORKFLOW_LEVELS = [{ path: "workflow", route: WorkflowLayoutRoute }] as const;

export const Workflows: Story = {
    args: { levels: [...WORKFLOW_LEVELS, { path: "/", route: WorkflowIndexRoute }], url: "/workflow" },
    parameters: { msw: { handlers: handlers(...workflowFixtures()) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Product photo set", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const WorkflowsEmpty: Story = {
    args: { levels: [...WORKFLOW_LEVELS, { path: "/", route: WorkflowIndexRoute }], url: "/workflow" },
    parameters: { msw: { handlers: handlers(...workflowFixtures({ workflows: [] })) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("No workflows yet", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const WorkflowGallery: Story = {
    args: { levels: [...WORKFLOW_LEVELS, { path: "gallery", route: WorkflowGalleryRoute }], url: "/workflow/gallery" },
    parameters: { msw: { handlers: handlers(...workflowFixtures()) } },
    play: async ({ canvas }) => {
        // The workflow is featured, so it is drawn twice: in the Featured row and in the grid. The two come from separate queries.
        await waitFor(() => expect(canvas.getAllByRole("link", { name: "Storyboard to clip" })).toHaveLength(2), PAGE_WAIT);

        // Each card is a link to the read-only page of its workflow, so it opens by mouse and by keyboard.
        const [link] = canvas.getAllByRole("link", { name: "Storyboard to clip" });

        await expect(link).toHaveAttribute("href", "/workflow/published/gallery_1");

        // The link covers the whole card: a click on the description, away from the title, lands on it. Both are asked inside one card.
        const card = link?.closest<HTMLElement>('[data-slot="card"]');

        await expect(card).not.toBeNull();

        const description = within(card as HTMLElement).getByText("Draft a storyboard, render each frame and stitch them into a clip.");
        const { height, left, top, width } = description.getBoundingClientRect();

        await expect(document.elementFromPoint(left + width / 2, top + height / 2)).toBe(link);
    },
};

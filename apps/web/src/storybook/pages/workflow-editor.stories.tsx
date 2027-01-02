import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { useWorkflowStore } from "@/features/workflow/stores/workflow-store";
import { Route as WorkflowEditorRoute } from "@/routes/(chat)/workflow/$workflowId";
import { Route as WorkflowLayoutRoute } from "@/routes/(chat)/workflow/route";
import { chatFixtures } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { EXISTING_WORKFLOW, NEW_WORKFLOW, RUNNING_EXECUTIONS, WORKFLOW_ID, workflowEditorFixtures } from "@/storybook/fixtures/workflow";
import { lunora, lunoraHandlers, lunoraPending } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { expectInPage, PHONE } from "@/storybook/play";

// The editor loads its route chunk, the canvas library, then the workflow; with four browser projects running at once that can outlast a few seconds.
const PAGE_WAIT = { timeout: 20_000 } as const;

const handlers = (...fixtures: ReturnType<typeof userFixtures>) => {
    return {
        gateway: gatewayModelsHandler(),
        lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...workflowEditorFixtures(), ...fixtures),
    };
};

/**
 * Opening one workflow: the header, the canvas with its node palette, toolbar and run controls, the run history panel
 * and the empty, loading and error states. Each story mounts the real workflow layout route and the editor route.
 */
const meta = {
    args: {
        levels: [
            { path: "workflow", route: WorkflowLayoutRoute },
            { path: "$workflowId", route: WorkflowEditorRoute },
        ],
        url: `/workflow/${WORKFLOW_ID}`,
    },
    component: StoryPage,
    parameters: { layout: "fullscreen", msw: { handlers: handlers() } },
    title: "Pages/Workflow editor",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** An existing workflow, nothing selected. */
export const Editor: Story = {
    play: async ({ canvas, canvasElement }) => {
        await expect(await canvas.findByRole("heading", { name: "Product photo set" }, PAGE_WAIT)).toBeVisible();
        await expect(await canvas.findByRole("button", { name: "Show run history" }, PAGE_WAIT)).toBeVisible();
        // The Result node's type is `output`, a class React Flow styles for its own built-in node: its wrapper must stay bare
        // (no white fill behind the card, no centred text), and the card's selects keep the label above them as their name.
        const wrapper = await waitFor(() => {
            const found = canvasElement.querySelector<HTMLElement>(".react-flow__node-output");

            expect(found).not.toBeNull();

            return found as HTMLElement;
        }, PAGE_WAIT);

        await expect(getComputedStyle(wrapper).backgroundColor).toBe("rgba(0, 0, 0, 0)");
        await expect(getComputedStyle(wrapper).textAlign).not.toBe("center");
        await expect(await canvas.findByRole("combobox", { name: "Output Type" }, PAGE_WAIT)).toBeVisible();
    },
};

/** A node picked on the canvas: its toolbar and selection ring show. The node's own settings live inside the node. */
export const NodeSelected: Story = {
    play: async ({ canvas }) => {
        const node = await canvas.findByText("Write the scene prompt", undefined, PAGE_WAIT);

        await userEvent.click(node);
        // Every node has its toolbar; the picked one is the first in the canvas order here.
        const [duplicate] = await canvas.findAllByRole("button", { name: /Duplicate/u }, PAGE_WAIT);

        await expect(duplicate).toBeVisible();
    },
};

/** The node palette: the rail at the left edge, one group opened, and the add-node popover from the bottom bar. */
export const PaletteOpen: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Expand Image operations" }, PAGE_WAIT));
        await userEvent.click(await canvas.findByRole("button", { name: "Add node" }, PAGE_WAIT));
        // "Text" is in the rail and, once open, in the add-node popover too: the popover's is the last.
        await waitFor(async () => expect(await canvas.findAllByRole("button", { name: "Text" })).toHaveLength(2), PAGE_WAIT);
    },
};

/** Past runs: a finished run opened to show each node's result, with a failed run and an older one below it. */
export const RunHistory: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Show run history" }, PAGE_WAIT));
        // The palette's collapsed groups are closed buttons too, there before the runs have rendered: find a run by its status. The newest is first.
        const [newestFinished] = await canvas.findAllByRole("button", { expanded: false, name: /Completed/u }, PAGE_WAIT);

        await userEvent.click(newestFinished as HTMLElement);
        await expect(await canvas.findByText("Node Results", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** A run in progress: the run controls show Stop and the status, and the history lists the running run first. */
export const RunInProgress: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...workflowEditorFixtures({ executions: RUNNING_EXECUTIONS })),
            },
        },
    },
    play: async ({ canvas }) => {
        // The run was started before the page was opened, and is picked up from there.
        await expect(await canvas.findByRole("button", { name: "Stop" }, PAGE_WAIT)).toBeVisible();
    },
};

/** The publish dialog opened from the header. */
export const PublishDialogOpen: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: /Publish/ }, PAGE_WAIT));
        const dialog = await within(document.body).findByRole("dialog", undefined, PAGE_WAIT);

        // The dialog fades in: wait for the end of it rather than judging its first frame.
        await waitFor(() => expect(dialog).toBeVisible(), PAGE_WAIT);
        await expect(within(dialog).queryByRole("textbox", { name: "Link to this workflow" })).toBeNull();
    },
};

/** The publish dialog of a workflow already in the gallery: its link, with the button to copy it, above the settings. */
export const PublishedDialogOpen: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    ...workflowEditorFixtures({ workflow: { ...EXISTING_WORKFLOW, galleryCategory: "image", galleryTags: ["photo"], isPublic: true } }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Published" }, PAGE_WAIT));
        const dialog = await within(document.body).findByRole("dialog", undefined, PAGE_WAIT);

        // The dialog fades in: wait for the end of it rather than judging its first frame.
        await waitFor(() => expect(dialog).toBeVisible(), PAGE_WAIT);
        await expect(within(dialog).getByRole("textbox", { name: "Link to this workflow" })).toHaveValue(
            `${globalThis.location.origin}/workflow/published/${WORKFLOW_ID}`,
        );
        await expect(within(dialog).getByRole("button", { name: "Copy to clipboard" })).toBeVisible();
    },
};

/** The template picker opened from the controls bar. */
export const TemplatesOpen: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: /Templates/ }, PAGE_WAIT));
        const dialog = await within(document.body).findByRole("dialog", undefined, PAGE_WAIT);

        // The dialog fades in: wait for the end of it rather than judging its first frame.
        await waitFor(() => expect(dialog).toBeVisible(), PAGE_WAIT);
    },
};

/** The keyboard shortcuts dialog opened from the controls bar. */
export const ShortcutsOpen: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Keyboard shortcuts" }, PAGE_WAIT));
        const dialog = await within(document.body).findByRole("dialog", undefined, PAGE_WAIT);

        // The dialog fades in: wait for the end of it rather than judging its first frame.
        await waitFor(() => expect(dialog).toBeVisible(), PAGE_WAIT);
    },
};

/** A workflow just created: an empty canvas under an untitled header. */
export const EmptyWorkflow: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    ...workflowEditorFixtures({ executions: [], workflow: NEW_WORKFLOW }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { name: "Untitled Workflow" }, PAGE_WAIT)).toBeVisible();
    },
};

/** The workflow is still loading. */
export const Loading: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    ...workflowEditorFixtures(),
                    lunoraPending(api.workflow.functions.getWorkflow),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Loading workflow...", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** On a phone Save, Run and Publish are in view; the other actions unfold below them, each with its name. */
export const PhoneActions: Story = {
    ...PHONE,
    play: async ({ canvas }) => {
        for (const name of ["Publish", "Saved", "Run"]) {
            await expectInPage(await canvas.findByRole("button", { name }, PAGE_WAIT));
        }

        const more = canvas.getByRole("button", { name: "More actions" });

        await expectInPage(more);
        await expect(more).toHaveAttribute("aria-expanded", "false");
        await expect(canvas.queryByRole("button", { name: "Templates" })).toBeNull();
        await userEvent.click(more);
        await expect(more).toHaveAttribute("aria-expanded", "true");

        for (const name of [
            "Templates",
            "AI Generate",
            "Import workflow",
            "Export workflow",
            "Auto-layout",
            "Keyboard shortcuts",
            "Undo (Ctrl+Z)",
            "Redo (Ctrl+Shift+Z)",
            /^History/u,
            "Show run history",
            "Preview",
            "Run",
        ]) {
            await expectInPage(canvas.getByRole("button", { name }));
        }
    },
};

/** The dialogs are sheets on a phone; the button that opens one is the same. */
export const PhoneTemplates: Story = {
    ...PHONE,
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "More actions" }, PAGE_WAIT));
        await userEvent.click(canvas.getByRole("button", { name: "Templates" }));

        const sheet = within(await screen.findByRole("dialog", { name: "Workflow Templates" }, PAGE_WAIT));

        await expect(sheet.getByRole("tab", { name: /^Image/u })).toBeVisible();
    },
};

/** On a small phone the sheet is taller than it may be: it scrolls down to the button that generates. */
export const SmallPhoneGenerate: Story = {
    globals: { viewport: { isRotated: false, value: "small" } },
    parameters: { viewport: { options: { small: { name: "Small phone", styles: { height: "568px", width: "320px" }, type: "mobile" } } } },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "More actions" }, PAGE_WAIT));
        await userEvent.click(canvas.getByRole("button", { name: "AI Generate" }));

        const generate = within(await screen.findByRole("dialog", { name: "Generate Workflow with AI" }, PAGE_WAIT)).getByRole("button", { name: "Generate" });

        await waitFor(async () => {
            generate.scrollIntoView();
            await expect(generate.getBoundingClientRect().bottom).toBeLessThanOrEqual(globalThis.innerHeight);
        });
    },
};

/** The run history fills the canvas on a phone, and can be closed again. */
export const PhoneRunHistory: Story = {
    ...PHONE,
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "More actions" }, PAGE_WAIT));
        await userEvent.click(canvas.getByRole("button", { name: "Show run history" }));
        await expectInPage(await canvas.findByRole("region", { name: "Execution history" }, PAGE_WAIT));
        await expectInPage(canvas.getByRole("button", { name: "Close execution history" }));
    },
};

/** The workflow does not exist, or belongs to someone else. */
export const NotFound: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...workflowEditorFixtures({ workflow: null })),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Workflow not found", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** What the server is asked to save, for the story below that plays another tab's change to a step. */
const savesOfConflict: { changes: { putNodes?: { id: string; rev?: number }[] }; baseRevision: number }[] = [];

/**
 * Another tab changed a step this tab changes too: the first save is refused for that step and answered with the step as it stands. The page
 * names it above the canvas, keeps the person's version, and "Keep mine" sends it again with the revision it now has.
 */
export const ConflictWithAnotherTab: Story = {
    parameters: {
        msw: {
            handlers: handlers(
                lunora(api.workflow.functions.saveWorkflowPatch, ((args: { baseRevision: number; changes: { putNodes?: { id: string; rev?: number }[] } }) => {
                    savesOfConflict.push(args);

                    const theirs = { data: { label: "Their prompt", model: "gpt-5-mini" }, id: "ai-1", position: { x: 560, y: 240 }, rev: 1, type: "ai" };

                    return savesOfConflict.length === 1
                        ? { droppedEdges: [], keptEdges: [], refused: [{ current: theirs, id: "ai-1", reason: "changed" }], revision: 1, status: "merged" }
                        : { droppedEdges: [], keptEdges: [], refused: [], revision: 2, status: "merged" };
                }) as never),
            ),
        },
    },
    play: async ({ canvas }) => {
        savesOfConflict.length = 0;
        await expect(await canvas.findByRole("heading", { name: "Product photo set" }, PAGE_WAIT)).toBeVisible();
        await canvas.findByText("Write the scene prompt", undefined, PAGE_WAIT);
        useWorkflowStore.getState().updateNode("ai-1", { label: "My prompt" });

        const notice = await canvas.findByText(/was also changed somewhere else/u, undefined, { timeout: 15_000 });

        await expect(notice).toBeVisible();
        // The person's version is still on the canvas.
        await expect(useWorkflowStore.getState().nodes.find((node) => node.id === "ai-1")?.data.label).toBe("My prompt");

        await userEvent.click(await canvas.findByRole("button", { name: "Keep mine, for “My prompt”" }));
        await waitFor(() => expect(savesOfConflict).toHaveLength(2), PAGE_WAIT);
        await expect(savesOfConflict[1]?.changes.putNodes?.[0]).toMatchObject({ id: "ai-1", rev: 1 });
        await waitFor(() => expect(canvas.queryByText(/was also changed somewhere else/u)).toBeNull(), PAGE_WAIT);
    },
};

import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";

import { organizationHandlers } from "@/storybook/fixtures/account";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraHandlers } from "@/storybook/lunora";

import type { TeamNote, TeamNoteList } from "../lib/team-notes";
import ProjectTeamNotes from "./project-team-notes";

const entry = (fields: Partial<TeamNote> & { id: string; title: string }): TeamNote => {
    return {
        authorLabel: "teammate",
        body: "Run the migrations before the deploy, never after.",
        canAccept: false,
        canChange: false,
        canRetire: false,
        createdAt: 1,
        kind: "note",
        status: "active",
        superseded: false,
        updatedAt: 1,
        ...fields,
    };
};

const DECISION = entry({
    authorLabel: "owner",
    body: "Postgres for everything that has to be queried.",
    decidedOn: "2026-10-12",
    id: "decision-1",
    kind: "decision",
    standing: true,
    title: "One database",
    why: "Joins across the services, and one thing to back up.",
});
const NOTE = entry({ id: "note-1", title: "Order of a release" });
const SUGGESTION = entry({
    body: "Run the migrations in their own step, before the deploy.",
    canAccept: true,
    id: "suggestion-1",
    status: "suggested",
    supersedesId: NOTE.id,
    title: "Migrations have a step of their own",
});

const listed = (value: TeamNoteList | null) => lunora(api.project_notes.functions.listProjectNotes, value);

const levels = lunora(api.project_notes.functions.listMemberNoteLevels, {
    continueCursor: null,
    defaultLevel: "read",
    enabled: true,
    grants: [{ level: "edit", memberId: "member_dorothy", updatedAt: 1, userId: "user_dorothy" }],
    isDone: true,
});

const handlers = (value: TeamNoteList | null) => {
    return {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), listed(value), levels), organization: organizationHandlers() } },
    };
};

const list = (level: TeamNoteList["level"], notes: TeamNote[], extra: Partial<TeamNoteList> = {}): TeamNoteList => {
    return { level, manage: false, notes, truncated: false, ...extra };
};

const owners = (enabled: boolean) =>
    list("edit", [{ ...DECISION, canRetire: true }, { ...NOTE, canChange: true, canRetire: true }, SUGGESTION], {
        manage: true,
        settings: { defaultLevel: "read", enabled },
    });

const meta = {
    args: { organizationId: "organization_acme", projectId: "project-1" },
    component: ProjectTeamNotes,
    decorators: [
        (Story) => (
            <div className="w-[40rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    // The signed-in member of the roster stands in for the owner, whose own level is not listed.
    parameters: { layout: "padded", persona: "org-member", ...handlers(owners(true)) },
    title: "Projects/Team notes",
} satisfies Meta<typeof ProjectTeamNotes>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The owner: the sharing switch, a level for each member, the entries and a suggestion to review. */
export const Owner: Story = {
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByRole("switch", { name: "Share with project members" })).toBeChecked();
        await expect(await canvas.findByRole("combobox", { name: "Dorothy Vaughan" })).toHaveTextContent("Read, write and review");
        await expect(canvas.queryByRole("combobox", { name: "Alan Turing" })).toBeNull();
        await expect(canvas.getByRole("button", { name: `Accept: ${SUGGESTION.title}` })).toBeEnabled();
    },
};

export const OwnerNotShared: Story = {
    parameters: handlers(owners(false)),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByRole("switch", { name: "Share with project members" })).not.toBeChecked();
        // Levels can be set before anyone is given access.
        await expect(await canvas.findByRole("combobox", { name: "Dorothy Vaughan" })).toHaveTextContent("Read, write and review");
    },
};

/** A member who may read, write and review: their own entry can be changed, another's only through a suggestion. */
export const Editor: Story = {
    parameters: handlers(list("edit", [DECISION, { ...NOTE, authorLabel: "you", canChange: true, canRetire: true }, SUGGESTION])),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByRole("button", { name: `Suggest a change: ${DECISION.title}` })).toBeEnabled();
        await expect(canvas.queryByRole("switch")).toBeNull();
    },
};

export const Suggester: Story = {
    parameters: handlers(list("suggest", [DECISION, { ...SUGGESTION, authorLabel: "you", canAccept: false, canChange: true, canRetire: true }])),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByRole("button", { name: `Withdraw: ${SUGGESTION.title}` })).toBeEnabled();
        await expect(canvas.queryByRole("button", { name: `Accept: ${SUGGESTION.title}` })).toBeNull();
    },
};

export const Reader: Story = {
    parameters: handlers(list("read", [DECISION, NOTE])),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await canvas.findByRole("listitem", { name: DECISION.title });
        await expect(canvas.queryByRole("button")).toBeNull();
    },
};

export const Empty: Story = {
    parameters: handlers(list("edit", [])),
    play: async ({ canvasElement }) => {
        await expect(await within(canvasElement).findByText("No notes or decisions yet.")).toBeVisible();
    },
};

/** Without access there is no section at all. */
export const Hidden: Story = {
    parameters: handlers(null),
    play: async ({ canvasElement }) => {
        await lunoraAnswered(api.project_notes.functions.listProjectNotes);
        await expect(within(canvasElement).queryByRole("heading", { name: "Team notes" })).toBeNull();
    },
};

/** The decision form, from the keyboard: what was decided, why, when and what it replaces. */
export const AddingADecision: Story = {
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await userEvent.click(await canvas.findByRole("button", { name: "Add decision" }));

        const form = within(await canvas.findByRole("group", { name: "Add a decision" }));

        await expect(form.getByRole("textbox", { name: "Title" })).toHaveFocus();
        await expect(form.getByRole("textbox", { name: "Why" })).toBeRequired();
        await expect(form.getByRole("combobox", { name: "Replaces" })).toBeVisible();
        await expect(form.getByRole("checkbox", { name: "Standing decision: applies to all work in the project" })).not.toBeChecked();
    },
};

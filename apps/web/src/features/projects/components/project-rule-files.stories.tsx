import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";

import { ago, DAY } from "@/storybook/clock";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraError, lunoraHandlers } from "@/storybook/lunora";

import ProjectRuleFiles from "./project-rule-files";

const FILES = [
    { content: "Answer in short paragraphs.", id: "style", mode: "always" as const, title: "Style" },
    { content: "Use snake_case columns.", globs: ["**/*.sql"], id: "sql", mode: "glob" as const, title: "SQL" },
    { content: "Run the deploy script, then check the logs.", description: "How we deploy a release", id: "deploy", mode: "auto" as const, title: "Deploy" },
];

const ruleFiles = (canEdit: boolean) => lunora(api.projects.functions.listProjectRuleFiles, { canEdit, canSuggest: false, files: FILES, revision: "r1" });

const REPOSITORY = { id: "repo-1", isDefault: true, revision: 0, url: "https://github.com/acme/web.git" };

const noRepositories = lunora(api.projects.functions.listProjectRepos, []);

/** The project lists one repository, whose instruction files the import finds (`listRepoRuleFiles`) and reads. */
const withRepo = (found: ReturnOf<typeof api.projects.rule_file_repo.listRepoRuleFiles>) =>
    lunoraHandlers(
        ...userFixtures(),
        ruleFiles(true),
        lunora(api.projects.functions.listProjectRepos, [REPOSITORY]),
        lunora(api.projects.rule_file_repo.listRepoRuleFiles, found),
        lunora(api.projects.rule_file_repo.readRepoRuleFiles, {
            files: [{ path: "AGENTS.md", status: "ok" as const, text: "# Agents\n\nRun the tests first." }],
            status: "ok" as const,
        }),
    );

const meta = {
    args: { projectId: "project-1" },
    component: ProjectRuleFiles,
    decorators: [
        (Story) => (
            <div className="w-[40rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "padded", msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ruleFiles(true), noRepositories) } } },
    title: "Projects/Rule files",
} satisfies Meta<typeof ProjectRuleFiles>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The owner's editor with a file read when needed: its line saying when to read it shows under its mode. */
export const WithFileReadWhenNeeded: Story = {
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const deploy = within(await canvas.findByRole("listitem", { name: "Deploy" }));

        await expect(deploy.getByRole("radio", { name: "When needed" })).toBeChecked();
        await expect(deploy.getByRole("textbox", { name: "When to read it" })).toHaveValue("How we deploy a release");
        await expect(canvas.getByRole("button", { name: "Import files" })).toBeEnabled();
        await expect(canvas.getByRole("button", { name: "Import rule folder" })).toBeEnabled();
    },
};

/** A file read when needed without its line: the save is refused and the field marked. */
export const FileReadWhenNeededWithoutDescription: Story = {
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const deploy = within(await canvas.findByRole("listitem", { name: "Deploy" }));
        const description = deploy.getByRole("textbox", { name: "When to read it" });

        await userEvent.clear(description);
        await userEvent.click(canvas.getByRole("button", { name: "Save rule files" }));

        await expect(await canvas.findByRole("alert")).toHaveTextContent("A file read when needed needs a line saying when to read it.");
        await expect(description).toHaveAttribute("aria-invalid", "true");
    },
};

/** An uploaded AGENTS.md lands as one always file, unsaved until the owner saves. */
export const ImportedAgentsFile: Story = {
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await lunoraAnswered(api.projects.functions.listProjectRuleFiles);
        await canvas.findByRole("listitem", { name: "Style" });
        await userEvent.upload(canvas.getByTestId("rule-file-import"), new File(["# Agents\n\nRun the tests first."], "AGENTS.md", { type: "text/markdown" }));

        const imported = within(await canvas.findByRole("listitem", { name: "AGENTS.md" }));

        await expect(imported.getByRole("radio", { name: "Always" })).toBeChecked();
        await expect(canvas.getByText("1 rule file imported. Review, then save.")).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Save rule files" })).toBeEnabled();
    },
};

/** A member who may not edit: each file's mode, and a file read when needed with its line. */
export const ReadOnly: Story = {
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ruleFiles(false), noRepositories) } } },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByText("How we deploy a release")).toBeVisible();
        await expect(canvas.getByText("When needed")).toBeVisible();
        await expect(canvas.queryByRole("button", { name: "Import files" })).toBeNull();
    },
};

/** A project of an organization that takes suggestions, with one waiting. */
const suggestable = (canEdit: boolean) =>
    lunoraHandlers(
        ...userFixtures(),
        lunora(api.projects.functions.listProjectRuleFiles, { access: "suggest", canEdit, canSuggest: !canEdit, files: FILES, revision: "r1" }),
        noRepositories,
        lunora(api.projects.rule_file_proposals.listRuleFileProposals, [
            {
                canDecide: canEdit,
                createdAt: ago(DAY),
                fileId: "style",
                fileTitle: "Style",
                id: "proposal_1" as never,
                isMine: !canEdit,
                op: "replace" as const,
                proposerName: "Grace Hopper",
                status: "pending" as const,
            },
        ]),
    );

/** A member at "can suggest changes": they read the files, offer a change to each or a new one, and see their own suggestions. */
export const MemberMaySuggest: Story = {
    parameters: { msw: { handlers: { lunora: suggestable(false) } } },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByRole("button", { name: "Suggest a change to Style" })).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Suggest a new rule file" })).toBeVisible();
        await expect(await canvas.findByRole("button", { name: "View Style" })).toBeVisible();
    },
};

/** The owner with a suggestion waiting, and the choice of what members may do. */
export const OwnerWithSuggestion: Story = {
    parameters: { msw: { handlers: { lunora: suggestable(true) } } },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByRole("button", { name: "Review Style" })).toBeVisible();
        await expect(canvas.getByRole("combobox", { name: "Members of the organization" })).toBeVisible();
    },
};

/**
 * The project's repository: its instruction files are listed for the owner to pick (one that may be too long offered
 * unticked), and an AGENTS.md lands as one always draft.
 */
export const ImportFromRepo: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: withRepo({
                    commit: "c".repeat(40),
                    files: [
                        { path: "AGENTS.md", size: 32, tooLarge: false },
                        { path: "rules/huge.md", size: 900_000, tooLarge: true },
                        { path: "rules/wide.md", size: 300_000, tooLarge: false },
                    ],
                    status: "ok",
                    truncated: false,
                }),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await lunoraAnswered(api.projects.functions.listProjectRuleFiles);
        await userEvent.click(await canvas.findByRole("button", { name: "Import from repository" }));
        await userEvent.click(canvas.getByRole("button", { name: "Find files" }));

        const found = within(await canvas.findByRole("list", { name: "Files found" }));

        await expect(found.getByRole("checkbox", { name: "AGENTS.md" })).toBeChecked();
        await expect(found.getByRole("checkbox", { name: /huge/u })).toHaveAttribute("aria-disabled", "true");
        await expect(found.getByRole("checkbox", { name: /wide\.md\s*\(may be too long\)/u })).not.toBeChecked();
        await userEvent.click(canvas.getByRole("button", { name: "Import selected" }));

        const imported = within(await canvas.findByRole("listitem", { name: "AGENTS.md" }));

        await expect(imported.getByRole("radio", { name: "Always" })).toBeChecked();
        await expect(canvas.getByText("1 rule file imported. Review, then save.")).toBeVisible();
    },
};

/**
 * Links not followed, each with why, and a rules folder holding more files than one listing shows: none can be picked,
 * and the panel says how many are not listed.
 */
export const RepoLinksNotFollowed: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: withRepo({
                    commit: "c".repeat(40),
                    files: [
                        { path: "AGENTS.md", size: 32, tooLarge: false },
                        { path: "CLAUDE.md", refused: "broken", size: 9, tooLarge: false },
                        { path: "GEMINI.md", refused: "outside", size: 4, tooLarge: false },
                        { path: "rules/budget.md", refused: "budget", size: 9, tooLarge: false },
                        { path: "rules/chain.md", refused: "too_deep", size: 9, tooLarge: false },
                        { path: "rules/long.md", refused: "too_long", size: 2000, tooLarge: false },
                    ],
                    omitted: 12,
                    status: "ok",
                    truncated: false,
                }),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await userEvent.click(await canvas.findByRole("button", { name: "Import from repository" }));
        await userEvent.click(canvas.getByRole("button", { name: "Find files" }));

        const found = within(await canvas.findByRole("list", { name: "Files found" }));

        await expect(found.getByRole("checkbox", { name: /CLAUDE\.md\s*\(broken link: what it links to could not be found\)/u })).toHaveAttribute(
            "aria-disabled",
            "true",
        );
        await expect(found.getByRole("checkbox", { name: /chain\.md\s*\(links through too many other links\)/u })).toHaveAttribute("aria-disabled", "true");
        await expect(canvas.getByText("The rules folder holds 12 more files than this list shows.")).toBeVisible();
    },
};

/** The repository holds no instruction files: said in the panel, nothing added. */
export const RepoWithoutInstructionFiles: Story = {
    parameters: { msw: { handlers: { lunora: withRepo({ files: [], status: "ok", truncated: false }) } } },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await userEvent.click(await canvas.findByRole("button", { name: "Import from repository" }));
        await userEvent.click(canvas.getByRole("button", { name: "Find files" }));

        await expect(await canvas.findByText("No instruction files were found in this repository.")).toBeVisible();
    },
};

/** A repository too large for GitHub to list in full: what was listed is offered, and the panel says some may be missing. */
export const RepoListedInPart: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: withRepo({ commit: "c".repeat(40), files: [{ path: "AGENTS.md", size: 32, tooLarge: false }], status: "ok", truncated: true }),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await userEvent.click(await canvas.findByRole("button", { name: "Import from repository" }));
        await userEvent.click(canvas.getByRole("button", { name: "Find files" }));

        await expect(
            await canvas.findByText("This repository is too large for GitHub to list in full, so some instruction files may be missing here."),
        ).toBeVisible();
        await expect(canvas.getByRole("checkbox", { name: "AGENTS.md" })).toBeChecked();
    },
};

/** GitHub is not connected: the panel says where to connect it. */
export const RepoNotConnected: Story = {
    parameters: { msw: { handlers: { lunora: withRepo({ status: "not_connected" }) } } },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await userEvent.click(await canvas.findByRole("button", { name: "Import from repository" }));
        await userEvent.click(canvas.getByRole("button", { name: "Find files" }));

        await expect(await canvas.findByRole("alert")).toHaveTextContent("Connect GitHub in Settings → Connectors to import from a repository.");
    },
};

/** The project's repositories could not be loaded: the import says so and offers to load them again, never hides. */
export const RepositoriesNotLoaded: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ruleFiles(true),
                    lunoraError(api.projects.functions.listProjectRepos, "TOO_MANY_REQUESTS", "Slow down.", 429),
                ),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByRole("alert")).toHaveTextContent(
            "The project's repositories could not be loaded, so importing from one is not available.",
        );
        await expect(canvas.getByRole("button", { name: "Try again" })).toBeVisible();
    },
};

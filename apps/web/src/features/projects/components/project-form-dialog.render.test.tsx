// @vitest-environment jsdom

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ProjectFormDialog from "./project-form-dialog";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (value: string) => value, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { mutateAsync: vi.fn() };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const procedure = {
        mutationOptions: () => {
            return {};
        },
    };

    return {
        useCRPC: () => {
            return { projects: { functions: { createProject: procedure, updateProject: procedure } } };
        },
    };
});

vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [] };
});

const { toastError, toastInfo } = vi.hoisted(() => {
    return { toastError: vi.fn(), toastInfo: vi.fn() };
});

vi.mock("sonner", () => {
    return { toast: { error: toastError, info: toastInfo } };
});

// The rule files section stands in as controls that open unsaved changes, as an edit there does, and start a save of them.
vi.mock("@/features/projects/components/project-rule-files", () => {
    return {
        default: ({
            blockedSaveRequest,
            onDirtyChange,
            onSavingChange,
        }: {
            blockedSaveRequest: number;
            onDirtyChange: (dirty: boolean) => void;
            onSavingChange: (saving: boolean) => void;
        }) => (
            <>
                <output>Refused project saves: {blockedSaveRequest}</output>
                <button onClick={() => onDirtyChange(true)} type="button">
                    Edit a rule file
                </button>
                <button
                    onClick={() => {
                        onDirtyChange(true);
                        onSavingChange(true);
                    }}
                    type="button"
                >
                    Save a rule file
                </button>
            </>
        ),
    };
});

// The team notes panel stands in as a control that starts an entry, as typing in its form does.
vi.mock("@/features/projects/components/project-team-notes", () => {
    return {
        default: ({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) => (
            <button onClick={() => onDirtyChange(true)} type="button">
                Write a team note
            </button>
        ),
    };
});

vi.mock("@/features/knowledge/components/project-knowledge-collections", () => {
    return { default: () => null };
});

vi.mock("@/features/sharing-history/components/project-sharing-history", () => {
    return { default: ({ projectId }: { projectId: string }) => <p>Sharing history of {projectId}</p> };
});

vi.mock("@/features/projects/components/project-usage-summary", () => {
    return { default: () => null };
});

vi.mock("@/features/projects/components/project-repositories", () => {
    return { default: () => null };
});

// The worktree switch reads the backend and a feature flag of its own (`project-worktree-option.render.test.tsx`).
vi.mock("@/features/projects/components/project-worktree-option", () => {
    return { default: () => null };
});

// The servers and apps choice reads the backend and the person's servers (`project-tools-option.render.test.tsx`).
vi.mock("@/features/projects/components/project-tools-option", () => {
    return { default: () => null };
});

// So does the choice of skills (`project-skills-option.render.test.tsx`).
vi.mock("@/features/projects/components/project-skills-option", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/model-settings/reasoning-effort-selector", () => {
    return { ReasoningEffortSelector: () => null };
});

vi.mock("@/features/prompts/components/prompt-model-selector", () => {
    return { default: () => null };
});

const project = { _id: "p1", title: "Project" };

beforeEach(() => {
    // Base UI waits for a closing dialog's animations; jsdom has none.
    Element.prototype.getAnimations = () => [];
    // The dialog's scroll area needs a constructible observer; the setup's mock is an arrow function.
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
});

describe("project form dialog", () => {
    it("asks before a close drops unsaved rule file changes, and closes only once they are discarded", async () => {
        const user = userEvent.setup();
        const onClose = vi.fn();

        render(<ProjectFormDialog editingProject={project} onClose={onClose} open />);

        await user.click(screen.getByRole("button", { name: "Edit a rule file" }));
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByRole("alertdialog", { name: "Discard rule file changes?" })).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Keep editing" }));
        expect(onClose).not.toHaveBeenCalled();

        await user.keyboard("{Escape}");
        await user.click(await screen.findByRole("button", { name: "Discard changes" }));
        expect(onClose).toHaveBeenCalledOnce();
    });

    it("does not ask again on the next open after it was closed from outside while asking", async () => {
        const user = userEvent.setup();
        const onClose = vi.fn();
        const { rerender } = render(<ProjectFormDialog editingProject={project} onClose={onClose} open />);

        await user.click(screen.getByRole("button", { name: "Edit a rule file" }));
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByRole("alertdialog")).toBeTruthy();
        rerender(<ProjectFormDialog editingProject={project} onClose={onClose} open={false} />);
        rerender(<ProjectFormDialog editingProject={project} onClose={onClose} open />);

        await waitFor(() => {
            expect(screen.queryByRole("alertdialog")).toBeNull();
        });
    });

    it("neither closes nor offers to discard while a rule file save is on its way", async () => {
        const user = userEvent.setup();
        const onClose = vi.fn();

        render(<ProjectFormDialog editingProject={project} onClose={onClose} open />);

        await user.click(screen.getByRole("button", { name: "Save a rule file" }));
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        expect(toastInfo).toHaveBeenCalledWith("Your rule files are still saving.");
        expect(screen.queryByRole("alertdialog")).toBeNull();

        toastInfo.mockClear();
        await user.click(screen.getByRole("button", { name: "Update Project" }));

        await waitFor(() => {
            expect(toastInfo).toHaveBeenCalledWith("Your rule files are still saving.");
        });
        expect(onClose).not.toHaveBeenCalled();
    });

    it("hands a project save refused for unsaved rule file changes to the rule files section, not to a toast", async () => {
        const user = userEvent.setup();
        const onClose = vi.fn();

        render(<ProjectFormDialog editingProject={project} onClose={onClose} open />);

        expect(screen.getByText("Refused project saves: 0")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Edit a rule file" }));
        await user.click(screen.getByRole("button", { name: "Update Project" }));
        expect(await screen.findByText("Refused project saves: 1")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Update Project" }));
        expect(await screen.findByText("Refused project saves: 2")).toBeTruthy();

        expect(toastError).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    it("asks before a close drops a team note being written, in an organization project only", async () => {
        const user = userEvent.setup();
        const onClose = vi.fn();
        const { rerender } = render(<ProjectFormDialog editingProject={project} onClose={onClose} open />);

        expect(screen.queryByRole("button", { name: "Write a team note" })).toBeNull();
        rerender(<ProjectFormDialog editingProject={{ ...project, organizationId: "org-1" }} onClose={onClose} open />);

        await user.click(screen.getByRole("button", { name: "Write a team note" }));
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByRole("alertdialog", { name: "Discard your team note?" })).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();

        await user.click(screen.getByRole("button", { name: "Discard changes" }));
        expect(onClose).toHaveBeenCalledOnce();
    });

    it("offers the sharing history of the project being edited, and none for a new one", () => {
        const { rerender } = render(<ProjectFormDialog editingProject={project} onClose={vi.fn()} open />);

        expect(screen.getByText("Sharing history of p1")).toBeTruthy();
        rerender(<ProjectFormDialog onClose={vi.fn()} open />);

        expect(screen.queryByText("Sharing history of p1")).toBeNull();
    });

    it("closes at once with no unsaved rule file changes", async () => {
        const user = userEvent.setup();
        const onClose = vi.fn();

        render(<ProjectFormDialog editingProject={project} onClose={onClose} open />);

        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(onClose).toHaveBeenCalledOnce();
        expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("says why at the title when it is left blank", async () => {
        const user = userEvent.setup();

        render(<ProjectFormDialog onClose={vi.fn()} open />);
        await user.type(screen.getByRole("textbox", { name: "Title*" }), " ");

        expect(await screen.findByRole("textbox", { description: "Title is required", name: "Title*" })).toBeTruthy();
    });
});

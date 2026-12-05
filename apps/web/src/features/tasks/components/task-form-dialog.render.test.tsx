/**
 * The task form opened from a chat draft: an over-limit draft is described to a screen reader through the field, and the reason the
 * prefill left the project out shows beside the project field while that prefill is in use.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { INSTRUCTIONS_MAX } from "../lib/task-board";
import TaskFormDialog from "./task-form-dialog";

// Unit tests do not compile the Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useQuery: () => {
            return { data: undefined };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                tasks: {
                    functions: {
                        listTaskSkillOptions: {
                            queryOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("../hooks/use-task-projects", () => {
    return {
        default: () => {
            return {
                failed: false,
                hasMore: false,
                isLoadingMore: false,
                loadMore: () => {},
                projects: [],
                readableProjects: [],
                retry: () => {},
            };
        },
    };
});
vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [] };
});
vi.mock("@/features/chat/model-settings/reasoning-effort-selector", () => {
    return { ReasoningEffortSelector: () => null };
});
vi.mock("@neore/ui/components/responsive-dialog", () => {
    const Box = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;

    return {
        Dialog: Box,
        DialogContent: Box,
        DialogDescription: Box,
        DialogFooter: Box,
        DialogHeader: Box,
        DialogPanel: Box,
        DialogTitle: Box,
    };
});
vi.mock("@/features/projects/components/project-repo-picker", () => {
    return { default: () => null };
});
vi.mock("@/features/prompts/components/prompt-model-selector", () => {
    return { default: () => null };
});

const LIMIT_NOTE = /These instructions are/u;
const NOTICE = "That project could not be read, so the task opens without it.";

const mount = (prefill: Record<string, unknown>, notice?: string) =>
    render(<TaskFormDialog goals={[]} notice={notice} onClose={() => {}} onSubmit={async () => {}} open prefill={prefill} tasks={[]} />);

// The selects' positioning needs a constructible observer; the setup's mock is an arrow function.
beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
});

describe("task form from a draft", () => {
    it("points the instructions field at the limit note for an over-limit draft", async () => {
        mount({ instructions: "a".repeat(INSTRUCTIONS_MAX + 10), title: "t" });

        const field = await screen.findByLabelText("Instructions");
        const described = (field.getAttribute("aria-describedby") ?? "").split(" ");
        const note = screen.getByText(LIMIT_NOTE);

        expect(described).toContain(note.id);
        expect(note.id).not.toBe("");
    });

    it("describes the field by nothing it does not show for a draft that fits", async () => {
        mount({ instructions: "fits", title: "t" });

        const field = await screen.findByLabelText("Instructions");

        expect(field.getAttribute("aria-describedby")).toBeNull();
    });

    it("shows why the project was left out beside the project field", async () => {
        mount({ instructions: "fits", title: "t" }, NOTICE);

        const note = await screen.findByText(NOTICE);

        expect(note.getAttribute("role")).toBe("status");
    });

    it("shows no note when nothing was left out", async () => {
        mount({ instructions: "fits", title: "t" });

        await screen.findByLabelText("Instructions");

        expect(screen.queryByText(NOTICE)).toBeNull();
    });

    it("shows the note, and points the repository field at it, once a coding agent is the assignee", async () => {
        mount({ assignee: "codex", instructions: "fits", title: "t" }, NOTICE);

        const note = await screen.findByText(NOTICE);
        const repo = await screen.findByLabelText("Repository");

        expect(note.getAttribute("role")).toBe("status");
        expect((repo.getAttribute("aria-describedby") ?? "").split(" ")).toContain(note.id);
    });

    it("marks the instructions invalid as soon as text over the limit is entered, before any submit", async () => {
        mount({ instructions: "fits", title: "t" });

        const field = await screen.findByLabelText("Instructions");

        expect(field.getAttribute("aria-invalid")).toBe("false");
        fireEvent.change(field, { target: { value: "a".repeat(INSTRUCTIONS_MAX + 1) } });
        expect(field.getAttribute("aria-invalid")).toBe("true");
        expect(screen.getByText(LIMIT_NOTE)).toBeTruthy();
    });
});

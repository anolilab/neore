/**
 * The task form started from a chat draft opens with the board's goals and tasks, not with an empty board: loading and a failed
 * read have their own states.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import DraftTaskDialog from "./draft-task-dialog";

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

const NOW = 1_000_000_000_000;
const FORM = /form goals/u;

const state = vi.hoisted(() => {
    return {
        board: undefined as { goals: string[]; tasks: string[] } | undefined,
        isError: false,
        isFetching: false,
        updatedAt: 0,
        refetch: vi.fn(),
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { mutateAsync: vi.fn() };
        },
        useQuery: () => {
            return { data: state.board, dataUpdatedAt: state.updatedAt, isError: state.isError, isFetching: state.isFetching, refetch: state.refetch };
        },
        useQueryClient: () => {
            return { invalidateQueries: vi.fn() };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const option = () => {
        return {
            mutationOptions: () => {
                return {};
            },
            queryOptions: () => {
                return { queryKey: ["board"] };
            },
        };
    };

    return {
        useCRPC: () => {
            return { tasks: { functions: { createTask: option(), getTaskBoard: option() } } };
        },
    };
});
vi.mock("./task-form-dialog", () => {
    return {
        default: ({ goals, tasks }: { goals: string[]; tasks: string[] }) => <div role="dialog">{`form goals:${goals.length} tasks:${tasks.length}`}</div>,
    };
});
vi.mock("@neore/ui/components/responsive-dialog", () => {
    return {
        Dialog: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
        DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
        DialogDescription: ({ children, role }: { children: React.ReactNode; role?: string }) => <p role={role}>{children}</p>,
        DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
        DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
        DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
    };
});

beforeEach(() => {
    state.board = undefined;
    state.isError = false;
    state.isFetching = false;
    // The component's opening moment is NOW; a read at NOW is this opening's, one before it is from an earlier visit.
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    state.updatedAt = NOW;
    state.refetch.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("draft task dialog", () => {
    it("shows a loading note, not the form, while the board is read", () => {
        render(<DraftTaskDialog onClose={() => {}} prefill={{}} />);

        expect(screen.getByRole("status").textContent).toBe("Loading…");
        expect(screen.queryByText(FORM)).toBeNull();
    });

    it("shows a retryable error when the board cannot be read", () => {
        state.isError = true;
        render(<DraftTaskDialog onClose={() => {}} prefill={{}} />);

        expect(screen.getByRole("alert").textContent).toBe("Could not load your tasks and goals.");
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(state.refetch).toHaveBeenCalledTimes(1);
    });

    it("opens the form with the board's goals and tasks once it is read", () => {
        state.board = { goals: ["g1"], tasks: ["t1", "t2"] };
        render(<DraftTaskDialog onClose={() => {}} prefill={{}} />);

        expect(screen.getByText("form goals:1 tasks:2")).toBeTruthy();
    });

    it("treats a board cached from an earlier visit as loading until this opening's read completes", () => {
        state.board = { goals: ["old"], tasks: [] };
        state.updatedAt = NOW - 1;
        render(<DraftTaskDialog onClose={() => {}} prefill={{}} />);

        expect(screen.getByRole("status").textContent).toBe("Loading…");
        expect(screen.queryByText(FORM)).toBeNull();
    });

    it("shows loading, not the failure, while a retry of a failed board read runs", () => {
        state.isError = true;
        state.isFetching = true;
        render(<DraftTaskDialog onClose={() => {}} prefill={{}} />);

        expect(screen.getByRole("status").textContent).toBe("Loading…");
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });
});

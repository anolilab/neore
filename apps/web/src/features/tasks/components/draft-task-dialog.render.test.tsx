/**
 * The task form started from a chat draft opens with the board's goals and tasks, not with an empty board: loading and a failed
 * read have their own states.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

const FORM = /form goals/u;

const state = vi.hoisted(() => {
    return {
        board: undefined as { goals: string[]; tasks: string[] } | undefined,
        createOptions: undefined as unknown[] | undefined,
        createTask: vi.fn(),
        isError: false,
        online: true,
        submit: undefined as ((payload: unknown) => Promise<void>) | undefined,
        isFetching: false,
        refetch: vi.fn(),
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        onlineManager: { isOnline: () => state.online },
        useMutation: () => {
            return { mutateAsync: state.createTask };
        },
        useQuery: () => {
            return { data: state.board, isError: state.isError, isFetching: state.isFetching, refetch: state.refetch };
        },
        useQueryClient: () => {
            return { invalidateQueries: vi.fn() };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const option = () => {
        return {
            mutationOptions: (...args: unknown[]) => {
                state.createOptions = args;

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
        default: ({ goals, onSubmit, tasks }: { goals: string[]; onSubmit: (payload: unknown) => Promise<void>; tasks: string[] }) => {
            state.submit = onSubmit;

            return <div role="dialog">{`form goals:${goals.length} tasks:${tasks.length}`}</div>;
        },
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
    state.online = true;
    state.createTask.mockReset();
    state.submit = undefined;
    state.isFetching = false;
    state.refetch.mockReset();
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

    it("shows loading, not the failure, while a retry of a failed board read runs", () => {
        state.isError = true;
        state.isFetching = true;
        render(<DraftTaskDialog onClose={() => {}} prefill={{}} />);

        expect(screen.getByRole("status").textContent).toBe("Loading…");
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("sends the task online-only and never held for a reconnect", () => {
        state.board = { goals: [], tasks: [] };
        render(<DraftTaskDialog onClose={() => {}} prefill={{}} />);

        expect(state.createOptions?.[0]).toEqual(expect.objectContaining({ networkMode: "always", retry: 0 }));
        expect(state.createOptions?.[1]).toEqual({ onlineOnly: true });
    });

    it("refuses with the offline message, and sends nothing, while offline", async () => {
        state.board = { goals: [], tasks: [] };
        state.online = false;
        render(<DraftTaskDialog onClose={() => {}} prefill={{}} />);

        await expect(state.submit?.({})).rejects.toThrow("You are offline. Reconnect and try again.");
        expect(state.createTask).not.toHaveBeenCalled();
    });

    it("refuses, and sends nothing, when the account changed since the form opened", async () => {
        state.board = { goals: [], tasks: [] };
        render(<DraftTaskDialog accountUnchanged={() => false} onClose={() => {}} prefill={{}} />);

        await expect(state.submit?.({})).rejects.toThrow("Failed to save task");
        expect(state.createTask).not.toHaveBeenCalled();
    });

    it("sends the task when online and the account is unchanged", async () => {
        state.board = { goals: [], tasks: [] };
        render(<DraftTaskDialog accountUnchanged={() => true} onClose={() => {}} prefill={{}} />);

        await state.submit?.({ title: "t" });

        expect(state.createTask).toHaveBeenCalledWith({ title: "t" });
    });
});

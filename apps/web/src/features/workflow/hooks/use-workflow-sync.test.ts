import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowContent, WorkflowNode } from "../types";

const { save, state } = vi.hoisted(() => {
    return { save: vi.fn(), state: { workflow: null as { workflowContent: unknown } | null } };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skipToken"),
        useMutation: () => {
            return { mutateAsync: save };
        },
        useQuery: () => {
            return { data: state.workflow };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                workflow: {
                    functions: {
                        getWorkflow: { queryOptions: vi.fn() },
                        updateWorkflowContent: { mutationOptions: vi.fn() },
                    },
                },
            };
        },
        useLunoraAuth: () => {
            return { isAuthenticated: true, isLoading: false };
        },
    };
});

const { default: useWorkflowSync } = await import("./use-workflow-sync");

const step = (id: string, label: string): WorkflowNode => ({ data: { label }, id, position: { x: 10, y: 20 }, type: "text" }) as unknown as WorkflowNode;

const opened = (): WorkflowContent => {
    return { edges: [], nodes: [step("a", "a"), step("b", "b")], viewport: { x: 0, y: 0, zoom: 1 } };
};

/** What the server keeps of a save and answers, with the `rev` it stamps on the steps that changed or without it. */
const answerTo = (saved: WorkflowContent, stamped: boolean): WorkflowContent =>
    stamped ? { ...saved, nodes: saved.nodes.map((node) => ({ ...node, rev: 1 }) as WorkflowNode) } : saved;

describe("a tab that saves whole graphs", () => {
    let loads: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.useFakeTimers();
        useWorkflowStore.getState().reset();
        loads = vi.fn(useWorkflowStore.getState().loadContent);
        useWorkflowStore.setState({ loadContent: loads as never });
        state.workflow = { workflowContent: opened() };
        save.mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    /** Three edits, each saved after its pause and answered the way the server does; how often the tab loaded the graph again after the first load. */
    const reloadsAfterThreeEdits = async (stamped: boolean): Promise<number> => {
        save.mockImplementation(async ({ workflowContent }: { workflowContent: WorkflowContent }) => {
            state.workflow = { workflowContent: answerTo(workflowContent, stamped) };
        });

        const { rerender } = renderHook(() => useWorkflowSync("workflow-1"));

        loads.mockClear();

        for (const label of ["one", "two", "three"]) {
            act(() => {
                useWorkflowStore.setState({ isDirty: true, nodes: [step("a", label), step("b", "b")] });
            });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(2000);
            });
            rerender();
        }

        expect(save).toHaveBeenCalledTimes(3);

        return loads.mock.calls.length;
    };

    it("does not load the graph again when the answer to its save is what it sent", async () => {
        expect(await reloadsAfterThreeEdits(false)).toBe(0);
    });

    it("takes an answer with the server's revs for somebody else's change, and loads it: the server leaves them out of what a tab reads", async () => {
        expect(await reloadsAfterThreeEdits(true)).toBeGreaterThan(0);
    });
});

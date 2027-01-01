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

const step = (id: string, label: string, extra: Record<string, unknown> = {}): WorkflowNode =>
    ({ data: { label }, id, position: { x: 10, y: 20 }, type: "text", ...extra }) as unknown as WorkflowNode;

/** What the editor writes for a group of two steps: the group, and members that name it. */
const grouped = (label: string): WorkflowNode[] => [
    step("g", "group", { height: 350, style: { height: 180, width: 760 }, type: "group", width: 500 }),
    step("a", label, { parentId: "g" }),
    step("b", "b", { parentId: "g" }),
];

const opened = (): WorkflowContent => {
    return { edges: [], nodes: grouped("a"), viewport: { x: 0, y: 0, zoom: 1 } };
};

/** The same object with its keys in the reverse order, and a key that holds nothing: what the server's merge makes of a step it wrote. */
const reordered = (node: WorkflowNode): WorkflowNode =>
    ({ ...Object.fromEntries(Object.entries(node).toReversed()), rev: undefined }) as unknown as WorkflowNode;

type Answer = (saved: WorkflowContent) => WorkflowContent;

const sameAsSent: Answer = (saved) => saved;
const withRevs: Answer = (saved) => {
    return { ...saved, nodes: saved.nodes.map((node) => ({ ...node, rev: 1 }) as WorkflowNode) };
};
const keysReordered: Answer = (saved) => {
    return { ...saved, nodes: saved.nodes.map((node) => reordered(node)) };
};
const nodesReordered: Answer = (saved) => {
    return { ...saved, nodes: saved.nodes.toReversed() };
};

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

    /** Three edits of a grouped graph, each saved after its pause and answered by `answer`; how often the tab loaded the graph again after the first load. */
    const reloadsAfterThreeEdits = async (answer: Answer): Promise<number> => {
        save.mockImplementation(async ({ workflowContent }: { workflowContent: WorkflowContent }) => {
            state.workflow = { workflowContent: answer(workflowContent) };
        });

        const { rerender } = renderHook(() => useWorkflowSync("workflow-1"));

        loads.mockClear();

        for (const label of ["one", "two", "three"]) {
            act(() => {
                useWorkflowStore.setState({ isDirty: true, nodes: grouped(label) });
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
        expect(await reloadsAfterThreeEdits(sameAsSent)).toBe(0);
    });

    it("does not load it again when the server answers the same steps with their keys in another order, or with a key that holds nothing", async () => {
        expect(await reloadsAfterThreeEdits(keysReordered)).toBe(0);
    });

    it("loads it when the steps come in another order, which the canvas depends on", async () => {
        expect(await reloadsAfterThreeEdits(nodesReordered)).toBeGreaterThan(0);
    });

    it("takes an answer with the server's revs for somebody else's change, and loads it: the server leaves them out of what a tab reads", async () => {
        expect(await reloadsAfterThreeEdits(withRevs)).toBeGreaterThan(0);
    });
});

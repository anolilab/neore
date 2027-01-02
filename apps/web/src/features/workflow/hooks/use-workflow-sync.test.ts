import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSyncStore } from "../stores/sync-store";
import { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowContent, WorkflowNode } from "../types";
import { FakeServer, step } from "../utils/sync-test-kit";

const { save, state } = vi.hoisted(() => {
    return { save: vi.fn(), state: { guards: 0, isNative: false } };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});
vi.mock("@/lib/native/bridge", () => {
    return { isNativeShell: () => state.isNative };
});
vi.mock("@/lib/unload-guard", () => {
    return {
        acquireUnloadGuard: () => {
            state.guards += 1;

            return () => {
                state.guards -= 1;
            };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { mutateAsync: save };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { workflow: { functions: { updateWorkflowContent: { mutationOptions: vi.fn() } } } };
        },
    };
});

const { default: useWorkflowSync } = await import("./use-workflow-sync");

/** What the editor writes for a group of two steps: the group, and members that name it. */
const grouped = (label: string): WorkflowNode[] => [
    step("g", "group", { height: 350, style: { height: 180, width: 760 }, type: "group", width: 500 }),
    step("a", label, { parentId: "g" }),
    step("b", "b", { parentId: "g" }),
];

const readOf = (nodes: WorkflowNode[]) => {
    return { workflowContent: { edges: [], nodes } as WorkflowContent };
};

/** The graph the canvas was loaded from, as `useWorkflow` reports it. */
const loadedOf = (nodes: WorkflowNode[], projectId = "workflow-1") => {
    return { content: { edges: [], nodes }, projectId };
};

const LOADED_A = loadedOf(grouped("a"));
const READ_A = readOf(grouped("a"));
const LOADED_Z = loadedOf([step("z", "zeta")], "workflow-2");

const open = (nodes: WorkflowNode[], projectId = "workflow-1"): void => {
    useWorkflowStore.getState().reset();
    useWorkflowStore.getState().setProjectId(projectId);
    useWorkflowStore.getState().loadContent({ edges: [], nodes });
};

const pause = async (ms: number): Promise<void> => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
};

/** The same object with its keys in the reverse order, and a key that holds nothing: what the server makes of a step it wrote. */
const reordered = (node: WorkflowNode): WorkflowNode =>
    ({ ...Object.fromEntries(Object.entries(node).toReversed()), rev: undefined }) as unknown as WorkflowNode;

describe("the workflow sync hook", () => {
    let loads: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.useFakeTimers();
        useSyncStore.getState().reset();
        open(grouped("a"));
        loads = vi.fn(useWorkflowStore.getState().loadContent);
        useWorkflowStore.setState({ loadContent: loads as never });
        save.mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    /** Three edits of a grouped graph, each saved after its pause and answered by `answer`; how often the tab loaded the graph again after the first load. */
    const reloadsAfterThreeEdits = async (answer: (saved: WorkflowNode[]) => WorkflowNode[]): Promise<number> => {
        let server = grouped("a");

        save.mockImplementation(async ({ workflowContent }: { workflowContent: WorkflowContent }) => {
            server = answer(workflowContent.nodes);
            await Promise.resolve();
        });

        const { rerender } = renderHook(({ nodes }) => useWorkflowSync("workflow-1", readOf(nodes), LOADED_A), { initialProps: { nodes: server } });

        loads.mockClear();

        for (const label of ["one", "two", "three"]) {
            act(() => {
                useWorkflowStore.setState({ isDirty: true, nodes: grouped(label) });
            });
            await pause(4500);
            rerender({ nodes: server });
        }

        expect(save).toHaveBeenCalledTimes(3);

        return loads.mock.calls.length;
    };

    it("does not load the graph again when the answer to its save is what it sent", async () => {
        expect(await reloadsAfterThreeEdits((saved) => saved)).toBe(0);
    });

    it("does not load it again when the server answers the same steps with their keys in another order, or with a key that holds nothing", async () => {
        expect(await reloadsAfterThreeEdits((saved) => saved.map((node) => reordered(node)))).toBe(0);
    });

    it("loads it when the steps come in another order, which the canvas depends on", async () => {
        expect(await reloadsAfterThreeEdits((saved) => saved.toReversed())).toBeGreaterThan(0);
    });

    it("saves from the button, Ctrl+S and Run alike, through the returned flush", async () => {
        save.mockResolvedValue(undefined);

        const { result } = renderHook(() => useWorkflowSync("workflow-1", READ_A, LOADED_A));

        act(() => {
            useWorkflowStore.getState().updateNode("a", { label: "changed" });
        });

        await act(async () => {
            expect(await result.current.flush()).toEqual({ ok: true });
        });

        expect(save).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[0]?.[0].projectId).toBe("workflow-1");
        expect(useWorkflowStore.getState().isDirty).toBe(false);
    });

    it("sends what is unsaved when the page is left, to the workflow it belongs to, even as another is loaded", async () => {
        const server = new FakeServer({ edges: [], nodes: grouped("a") }, "workflow-1");

        save.mockImplementation(async ({ projectId, workflowContent }: { projectId: string; workflowContent: WorkflowContent }) => {
            await Promise.resolve();
            expect(projectId).toBe("workflow-1");
            server.saveWhole(workflowContent);
        });

        const { unmount } = renderHook(() => useWorkflowSync("workflow-1", READ_A, LOADED_A));

        act(() => {
            useWorkflowStore.getState().updateNode("a", { label: "left behind" });
        });
        unmount();
        act(() => {
            useWorkflowStore.getState().loadContent({ edges: [], nodes: [] });
        });
        await pause(0);

        expect(server.labelOf("a")).toBe("left behind");
    });

    it("lets a save under way when another workflow is opened end on the old one", async () => {
        const sent: { id: string; labels: unknown[] }[] = [];

        save.mockImplementation(async ({ projectId, workflowContent }: { projectId: string; workflowContent: WorkflowContent }) => {
            await Promise.resolve();
            sent.push({ id: projectId, labels: workflowContent.nodes.map((node) => (node.data as { label: string }).label) });
        });

        const { rerender } = renderHook(({ id, nodes }) => useWorkflowSync(id, readOf(nodes), id === "workflow-1" ? LOADED_A : LOADED_Z), {
            initialProps: { id: "workflow-1", nodes: grouped("a") },
        });

        act(() => {
            useWorkflowStore.getState().updateNode("a", { label: "first workflow" });
        });
        // The page leaves the first workflow (its engine is disposed), and only then is the canvas loaded with the second.
        rerender({ id: "workflow-2", nodes: [step("z", "zeta")] });
        open([step("z", "zeta")], "workflow-2");
        await pause(5000);

        expect(sent.map((call) => call.id)).toEqual(["workflow-1"]);
        expect(sent[0]?.labels).toContain("first workflow");
        expect(useWorkflowStore.getState().nodes.map((node) => node.id)).toEqual(["z"]);
    });

    it("shows the save as trying again with a growing delay when it fails", async () => {
        save.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(undefined);
        renderHook(() => useWorkflowSync("workflow-1", READ_A, LOADED_A));
        act(() => {
            useWorkflowStore.getState().updateNode("a", { label: "stubborn" });
        });
        await pause(1500);

        expect(useSyncStore.getState().status).toMatchObject({ attempt: 1, phase: "retrying" });

        await pause(1000);

        expect(useSyncStore.getState().status).toMatchObject({ attempt: 2, phase: "retrying" });

        await pause(2000);

        expect(useSyncStore.getState().status.phase).toBe("saved");
        expect(useWorkflowStore.getState().isDirty).toBe(false);
    });

    it("starts from the graph the canvas was loaded from, so a changed query does not make the engine save the stale canvas", async () => {
        const changed = grouped("changed elsewhere");

        renderHook(() => useWorkflowSync("workflow-1", readOf(changed), LOADED_A));
        await pause(5000);

        expect(save).not.toHaveBeenCalled();
        expect(useWorkflowStore.getState().nodes.map((node) => (node.data as { label: string }).label)).toContain("changed elsewhere");
        expect(useWorkflowStore.getState().isDirty).toBe(false);
    });

    it("holds the browser's close warning while something is unsaved, and lets go when it is saved", async () => {
        save.mockResolvedValue(undefined);
        renderHook(() => useWorkflowSync("workflow-1", READ_A, LOADED_A));

        expect(state.guards).toBe(0);

        act(() => {
            useWorkflowStore.getState().updateNode("a", { label: "unsaved" });
        });

        expect(state.guards).toBe(1);

        await pause(2000);

        expect(state.guards).toBe(0);
    });

    it("does not hold the close warning in the desktop app, which would keep the window from quitting", () => {
        state.isNative = true;
        renderHook(() => useWorkflowSync("workflow-1", READ_A, LOADED_A));
        act(() => {
            useWorkflowStore.getState().updateNode("a", { label: "unsaved" });
        });

        expect(state.guards).toBe(0);

        state.isNative = false;
    });

    it("finds nothing to send when nothing changed", async () => {
        renderHook(() => useWorkflowSync("workflow-1", READ_A, LOADED_A));
        await pause(5000);

        expect(save).not.toHaveBeenCalled();
    });
});

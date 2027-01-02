import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSyncStore } from "../stores/sync-store";
import { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowNode } from "../types";
import { FakeServer, step, wire } from "../utils/sync-test-kit";

const { patch, state, whole } = vi.hoisted(() => {
    return {
        patch: vi.fn(),
        state: { flag: undefined as boolean | undefined, read: undefined as (() => unknown) | undefined },
        whole: vi.fn(),
    };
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
        useMutation: (options: { run: (variables: never) => Promise<unknown> }) => {
            return { mutateAsync: options.run };
        },
        useQueryClient: () => {
            return { fetchQuery: async () => await state.read?.() };
        },
    };
});
vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagEnabled: () => state.flag };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                workflow: {
                    functions: {
                        getWorkflow: {
                            queryOptions: () => {
                                return {};
                            },
                        },
                        saveWorkflowPatch: {
                            mutationOptions: () => {
                                return { run: patch };
                            },
                        },
                        updateWorkflowContent: {
                            mutationOptions: () => {
                                return { run: whole };
                            },
                        },
                    },
                },
            };
        },
    };
});

const { default: useWorkflowSync } = await import("./use-workflow-sync");

const graph = () => {
    return { edges: [wire("w1", "a", "b")], nodes: [step("a", "alpha"), step("b", "beta", { position: { x: 200, y: 0 } })] };
};

/** What `getWorkflow` answers a tab that asked for revisions. */
const readOf = (server: FakeServer) => {
    const { edges, nodes, revision } = server.read();

    return { workflowContent: { edges, nodes }, workflowRevision: revision };
};

const labelOn = (server: FakeServer, id: string): unknown => (server.nodes.find((node) => node.id === id)?.data as { label?: unknown } | undefined)?.label;

const open = (server: FakeServer, projectId = "workflow-1"): void => {
    const { edges, nodes } = server.read();

    useWorkflowStore.getState().reset();
    useWorkflowStore.getState().setProjectId(projectId);
    useWorkflowStore.getState().loadContent({ edges, nodes: nodes.map(({ rev: _rev, ...node }) => node) as unknown as WorkflowNode[] });
};

const say = (id: string, label: string): void => {
    act(() => {
        useWorkflowStore.getState().updateNode(id, { label });
    });
};

const pause = async (ms: number): Promise<void> => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
};

describe("the workflow sync hook", () => {
    let server: FakeServer;

    beforeEach(() => {
        vi.useFakeTimers();
        server = new FakeServer(graph());
        patch.mockReset();
        whole.mockReset();
        patch.mockImplementation(async ({ baseRevision, changes }: { baseRevision: number; changes: never }) => await server.savePatch(baseRevision, changes));
        whole.mockImplementation(async ({ workflowContent }: { workflowContent: never }) => {
            await Promise.resolve(server.saveWhole(workflowContent));
        });
        state.read = () => readOf(server);
        state.flag = true;
        useSyncStore.getState().reset();
        open(server);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("sends only what changed, after the pause, and from the button, Ctrl+S and Run alike", async () => {
        const { result } = renderHook(() => useWorkflowSync("workflow-1", readOf(server)));

        say("a", "one");
        await pause(1500);

        expect(patch).toHaveBeenCalledTimes(1);
        expect(patch.mock.calls[0]?.[0]).toMatchObject({ baseRevision: 0, projectId: "workflow-1" });
        expect(patch.mock.calls[0]?.[0].changes.putNodes).toHaveLength(1);
        expect(whole).not.toHaveBeenCalled();

        say("b", "two");

        await act(async () => {
            expect(await result.current.flush()).toEqual({ ok: true });
        });

        expect(labelOn(server, "b")).toBe("two");
        expect(patch).toHaveBeenCalledTimes(2);
    });

    it("takes in a change that arrives from another tab, without replacing the canvas", async () => {
        const { rerender } = renderHook(({ workflow }) => useWorkflowSync("workflow-1", workflow), { initialProps: { workflow: readOf(server) } });

        useWorkflowStore.getState().selectNode("a");
        say("a", "mine, unsaved");
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));
        rerender({ workflow: readOf(server) });

        expect(useWorkflowStore.getState().nodes.map((node) => (node.data as { label: string }).label)).toEqual(["mine, unsaved", "theirs"]);
        expect(useWorkflowStore.getState().selectedNodeId).toBe("a");
        expect(useWorkflowStore.getState().isDirty).toBe(true);

        await pause(1500);

        expect(labelOn(server, "a")).toBe("mine, unsaved");
        expect(useWorkflowStore.getState().isDirty).toBe(false);
    });

    it("shows a step changed in both tabs until the person chooses, and keeps saving the rest", async () => {
        const { rerender, result } = renderHook(({ workflow }) => useWorkflowSync("workflow-1", workflow), { initialProps: { workflow: readOf(server) } });

        say("b", "mine");
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));
        rerender({ workflow: readOf(server) });

        expect(useSyncStore.getState().status.conflicts.map((conflict) => conflict.id)).toEqual(["b"]);

        say("a", "other");
        await pause(1500);

        expect(labelOn(server, "a")).toBe("other");
        expect(labelOn(server, "b")).toBe("theirs");

        act(() => {
            result.current.resolve("b", "mine");
        });
        await pause(0);

        expect(labelOn(server, "b")).toBe("mine");
        expect(useSyncStore.getState().status.conflicts).toEqual([]);
    });

    it("sends what is unsaved when the page is left, to the workflow it belongs to, even as another is loaded", async () => {
        const { unmount } = renderHook(() => useWorkflowSync("workflow-1", readOf(server)));

        say("a", "left behind");
        unmount();
        act(() => {
            useWorkflowStore.getState().loadContent({ edges: [], nodes: [] });
        });
        await pause(0);

        expect(patch.mock.calls[0]?.[0].projectId).toBe("workflow-1");
        expect(labelOn(server, "a")).toBe("left behind");
    });

    it("lets a save under way when another workflow is opened end on the old one", async () => {
        const other = new FakeServer({ nodes: [step("z", "zeta")] });
        const { rerender } = renderHook(({ id, workflow }) => useWorkflowSync(id, workflow), { initialProps: { id: "workflow-1", workflow: readOf(server) } });

        say("a", "first workflow");
        // The page leaves the first workflow (its engine is disposed), and only then is the canvas loaded with the second.
        rerender({ id: "workflow-2", workflow: readOf(other) });
        open(other, "workflow-2");
        await pause(1500);

        expect(labelOn(server, "a")).toBe("first workflow");
        expect(patch.mock.calls.map((call) => call[0].projectId)).toEqual(["workflow-1"]);
        expect(other.saves).toHaveLength(0);
        expect(useWorkflowStore.getState().nodes.map((node) => node.id)).toEqual(["z"]);
    });

    it("keeps saving whole graphs while the switch is off, and waits for it to be known", async () => {
        state.flag = undefined;

        const { rerender } = renderHook(() => useWorkflowSync("workflow-1", readOf(server)));

        say("a", "waiting");
        await pause(1500);

        // The flag service has not answered: nothing is sent yet, and nothing is lost.
        expect(whole).not.toHaveBeenCalled();
        expect(patch).not.toHaveBeenCalled();

        await pause(1000);
        rerender();
        await pause(1500);

        expect(whole).toHaveBeenCalledTimes(1);
        expect(patch).not.toHaveBeenCalled();
        expect(labelOn(server, "a")).toBe("waiting");
    });

    it("keeps whole-graph saving when the switch is off, takes in another tab's change when clean, and does not load it again after its own save", async () => {
        state.flag = false;

        const loads = vi.fn(useWorkflowStore.getState().loadContent);

        useWorkflowStore.setState({ loadContent: loads as never });

        const { rerender } = renderHook(({ workflow }) => useWorkflowSync("workflow-1", workflow), { initialProps: { workflow: readOf(server) } });

        loads.mockClear();

        for (const label of ["one", "two", "three"]) {
            say("a", label);
            await pause(1500);
            rerender({ workflow: readOf(server) });
        }

        expect(whole).toHaveBeenCalledTimes(3);
        expect(loads).not.toHaveBeenCalled();

        server.put(step("b", "from elsewhere", { position: { x: 200, y: 0 } }));
        rerender({ workflow: readOf(server) });

        expect(loads).toHaveBeenCalledTimes(1);
    });

    it("shows the save as trying again with a growing delay when it fails", async () => {
        renderHook(() => useWorkflowSync("workflow-1", readOf(server)));
        server.failures = 2;
        say("a", "stubborn");
        await pause(1500);

        expect(useSyncStore.getState().status).toMatchObject({ attempt: 1, phase: "retrying" });

        await pause(1000);

        expect(useSyncStore.getState().status).toMatchObject({ attempt: 2, phase: "retrying" });

        await pause(2000);

        expect(useSyncStore.getState().status.phase).toBe("saved");
        expect(labelOn(server, "a")).toBe("stubborn");
    });

    it("answers a save asked for while the switch is still unknown: at once when nothing is unsaved, and once the engine is there when something is", async () => {
        state.flag = undefined;

        const { result } = renderHook(() => useWorkflowSync("workflow-1", readOf(server)));

        await act(async () => {
            expect(await result.current.flush()).toEqual({ ok: true });
        });

        say("a", "waiting");

        const pending = result.current.flush();

        await pause(2500);

        expect(await pending).toEqual({ ok: true });
        expect(labelOn(server, "a")).toBe("waiting");
    });

    it("does not change how a workflow is saved when the switch arrives after the wait", async () => {
        state.flag = undefined;

        const { rerender } = renderHook(() => useWorkflowSync("workflow-1", readOf(server)));

        await pause(2500);

        state.flag = true;
        rerender();
        say("a", "after the wait");
        await pause(1500);

        expect(whole).toHaveBeenCalledTimes(1);
        expect(patch).not.toHaveBeenCalled();
    });

    it("finds no steps to send when nothing changed", async () => {
        renderHook(() => useWorkflowSync("workflow-1", readOf(server)));
        await pause(5000);

        expect(patch).not.toHaveBeenCalled();
        expect(whole).not.toHaveBeenCalled();
    });
});

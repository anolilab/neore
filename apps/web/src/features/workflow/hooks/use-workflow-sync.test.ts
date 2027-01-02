import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSyncStore } from "../stores/sync-store";
import { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowNode } from "../types";
import { dropHeldDrafts } from "../utils/held-draft";
import { forgetLefts } from "../utils/left-save";
import { FakeServer, step, wire } from "../utils/sync-test-kit";

const { patch, state } = vi.hoisted(() => {
    return { patch: vi.fn(), state: { guards: 0, isNative: false, read: undefined as (() => unknown) | undefined, user: "u1" } };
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
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: state.user } } };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: (options: { run: (variables: never) => Promise<unknown> }) => {
            return { mutateAsync: options.run };
        },
        useQueryClient: () => {
            return { fetchQuery: async () => await state.read?.() };
        },
    };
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
    const { edges, nodes, revision, viewport } = server.read();

    return { workflowContent: { edges, nodes, viewport }, workflowRevision: revision };
};

const loadedOf = (server: FakeServer, projectId = "workflow-1", userId = "u1") => {
    return { projectId, read: readOf(server), userId };
};

const labelOn = (server: FakeServer, id: string): unknown => (server.nodes.find((node) => node.id === id)?.data as { label?: unknown } | undefined)?.label;

const labels = (): unknown[] => useWorkflowStore.getState().nodes.map((node) => (node.data as { label: string }).label);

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
    let loaded: ReturnType<typeof loadedOf>;
    let current: ReturnType<typeof readOf>;

    beforeEach(() => {
        vi.useFakeTimers();
        server = new FakeServer(graph());
        patch.mockReset();
        patch.mockImplementation(async ({ baseRevision, changes }: { baseRevision: number; changes: never }) => await server.savePatch(baseRevision, changes));
        state.read = () => readOf(server);
        state.guards = 0;
        state.isNative = false;
        state.user = "u1";
        useSyncStore.getState().reset();
        globalThis.localStorage.clear();
        open(server);
        loaded = loadedOf(server);
        current = readOf(server);
    });

    afterEach(() => {
        forgetLefts();
        vi.useRealTimers();
    });

    it("sends only what changed, after the pause, and from the button, Ctrl+S and Run alike, with the view", async () => {
        const { result } = renderHook(() => useWorkflowSync("workflow-1", current, loaded));

        act(() => {
            useWorkflowStore.getState().setViewport({ x: 30, y: 40, zoom: 2 });
        });
        say("a", "one");
        await pause(1500);

        expect(patch).toHaveBeenCalledTimes(1);
        expect(patch.mock.calls[0]?.[0]).toMatchObject({ baseRevision: 0, projectId: "workflow-1", changes: { viewport: { x: 30, y: 40, zoom: 2 } } });
        expect(patch.mock.calls[0]?.[0].changes.putNodes).toHaveLength(1);

        say("b", "two");

        await act(async () => {
            expect(await result.current.flush()).toEqual({ ok: true });
        });

        expect(labelOn(server, "b")).toBe("two");
        expect(patch).toHaveBeenCalledTimes(2);
        expect(server.viewport).toEqual({ x: 30, y: 40, zoom: 2 });
    });

    it("takes in a change that arrives from another tab, without replacing the canvas", async () => {
        const { rerender } = renderHook(({ workflow }) => useWorkflowSync("workflow-1", workflow, loaded), { initialProps: { workflow: current } });

        useWorkflowStore.getState().selectNode("a");
        say("a", "mine, unsaved");
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));
        rerender({ workflow: readOf(server) });

        expect(labels()).toEqual(["mine, unsaved", "theirs"]);
        expect(useWorkflowStore.getState().selectedNodeId).toBe("a");
        expect(useWorkflowStore.getState().isDirty).toBe(true);

        await pause(1500);

        expect(labelOn(server, "a")).toBe("mine, unsaved");
        expect(useWorkflowStore.getState().isDirty).toBe(false);
    });

    it("shows a step changed in both tabs until the person chooses, and keeps saving the rest", async () => {
        const { rerender, result } = renderHook(({ workflow }) => useWorkflowSync("workflow-1", workflow, loaded), { initialProps: { workflow: current } });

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

    it("starts from the graph the canvas was loaded from, so a query that holds another graph does not make it save the stale canvas", async () => {
        server.put(step("b", "changed elsewhere", { position: { x: 200, y: 0 } }));

        renderHook(() => useWorkflowSync("workflow-1", readOf(server), loaded));
        await pause(5000);

        expect(patch).not.toHaveBeenCalled();
        expect(labels()).toEqual(["alpha", "changed elsewhere"]);
        expect(useWorkflowStore.getState().isDirty).toBe(false);
    });

    it("sends what is unsaved when the page is left, to the workflow it belongs to, even as another is loaded", async () => {
        const { unmount } = renderHook(() => useWorkflowSync("workflow-1", current, loaded));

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
        const { rerender } = renderHook(({ id, read, from }) => useWorkflowSync(id, read, from), {
            initialProps: { from: loaded, id: "workflow-1", read: current },
        });

        say("a", "first workflow");
        // The page leaves the first workflow (its engine is disposed), and only then is the canvas loaded with the second.
        rerender({ from: loadedOf(other, "workflow-2"), id: "workflow-2", read: readOf(other) });
        open(other, "workflow-2");
        await pause(1500);

        expect(labelOn(server, "a")).toBe("first workflow");
        expect(patch.mock.calls.map((call) => call[0].projectId)).toEqual(["workflow-1"]);
        expect(other.saves).toHaveLength(0);
        expect(useWorkflowStore.getState().nodes.map((node) => node.id)).toEqual(["z"]);
    });

    it("shows the save as trying again with a growing delay when it fails", async () => {
        renderHook(() => useWorkflowSync("workflow-1", current, loaded));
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

    it("holds the browser's close warning while something is unsaved, and not in the desktop app", async () => {
        renderHook(() => useWorkflowSync("workflow-1", current, loaded));

        expect(state.guards).toBe(0);

        say("a", "unsaved");

        expect(state.guards).toBe(1);

        await pause(2000);

        expect(state.guards).toBe(0);

        state.isNative = true;
        say("a", "unsaved again");

        expect(state.guards).toBe(0);
    });

    it("keeps a step waiting for a choice on this device, and offers it again when the workflow is opened again", async () => {
        const { rerender: rerenderFirst, unmount: leaveFirst } = renderHook(() => useWorkflowSync("workflow-1", current, loaded));

        say("b", "mine, not decided");
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));
        current = readOf(server);
        rerenderFirst();
        leaveFirst();

        expect(globalThis.localStorage.getItem("neore-workflow-held:u1:workflow-1")).toContain("mine, not decided");

        // Reloaded: the canvas comes from the server again, and nothing of the left copy is in memory.
        forgetLefts();
        open(server);

        const { result: again } = renderHook(() => useWorkflowSync("workflow-1", readOf(server), loadedOf(server)));

        expect(labels()).toEqual(["alpha", "mine, not decided"]);
        expect(useSyncStore.getState().status.conflicts.map((conflict) => conflict.id)).toEqual(["b"]);

        act(() => {
            again.current.resolve("b", "theirs");
        });

        expect(labels()).toEqual(["alpha", "theirs"]);
        expect(globalThis.localStorage.getItem("neore-workflow-held:u1:workflow-1")).toBeNull();
    });

    it("does not give one account's kept step to the next account that opens the same workflow on the page", async () => {
        const { rerender: rerenderFirst, unmount: leaveFirst } = renderHook(() => useWorkflowSync("workflow-1", current, loaded));

        say("b", "mine, not decided");
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));
        current = readOf(server);
        rerenderFirst();
        leaveFirst();

        // Another account signs in on the same page, without it being reloaded.
        state.user = "u2";
        open(server);
        renderHook(() => useWorkflowSync("workflow-1", readOf(server), loadedOf(server, "workflow-1", "u2")));

        expect(labels()).toEqual(["alpha", "theirs"]);
        expect(useSyncStore.getState().status.conflicts).toEqual([]);
        expect(globalThis.localStorage.getItem("neore-workflow-held:u2:workflow-1")).toBeNull();
        expect(globalThis.localStorage.getItem("neore-workflow-held:u1:workflow-1")).toContain("mine, not decided");
    });

    it("keeps nothing on the device for a page that was open at sign-out, when it closes its editor after the clean-up", async () => {
        const { rerender, unmount } = renderHook(() => useWorkflowSync("workflow-1", current, loaded));

        say("b", "mine, not decided");
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));
        current = readOf(server);
        rerender();
        say("b", "typed on after the conflict");

        expect(globalThis.localStorage.getItem("neore-workflow-held:u1:workflow-1")).toContain("mine, not decided");

        dropHeldDrafts("u1");
        unmount();

        expect(globalThis.localStorage.getItem("neore-workflow-held:u1:workflow-1")).toBeNull();
    });

    it("does not start from a graph another account loaded", async () => {
        state.user = "u2";
        renderHook(() => useWorkflowSync("workflow-1", current, loaded));
        say("a", "typed by the second account");
        await pause(5000);

        expect(patch).not.toHaveBeenCalled();
    });

    it("finds nothing to send when nothing changed", async () => {
        renderHook(() => useWorkflowSync("workflow-1", current, loaded));
        await pause(5000);

        expect(patch).not.toHaveBeenCalled();
    });
});

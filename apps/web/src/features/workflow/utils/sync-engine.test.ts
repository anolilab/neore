import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useWorkflowStore } from "../stores/workflow-store";
import type { SavedNode } from "./graph-sync";
import { MAX_ITEMS } from "./graph-sync";
import { forgetLefts } from "./left-save";
import type { HeldStep } from "./sync-engine";
import { closeEditors, FakeServer, freshStore, nodesOf, openEditor, step, typeInto, wire } from "./sync-test-kit";

const labelsOfCanvas = (store: typeof useWorkflowStore): unknown[] => nodesOf(store).map((node) => node.label);

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

const SAVE_AFTER_MS = 1500;

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    closeEditors();
    vi.useRealTimers();
});

const byText = (a: string, b: string): number => a.localeCompare(b);

const pause = async (ms = SAVE_AFTER_MS): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
};

const graph = (): { edges: ReturnType<typeof wire>[]; nodes: SavedNode[] } => {
    return {
        edges: [wire("w1", "a", "b")],
        nodes: [step("a", "alpha"), step("b", "beta", { position: { x: 200, y: 0 } }), step("c", "gamma", { position: { x: 400, y: 0 } })],
    };
};

const labelOn = (server: FakeServer, id: string): unknown => (server.nodes.find((node) => node.id === id)?.data as { label?: unknown } | undefined)?.label;

describe("saving what changed", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    it("sends only the step that was changed, and the canvas is saved once the server has it", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "b", "beta two");
        await pause();

        expect(server.saves).toHaveLength(1);
        expect(server.saves[0]?.patch?.putNodes).toEqual([expect.objectContaining({ id: "b", rev: 0 })]);
        expect(labelOn(server, "b")).toBe("beta two");
        expect(editor.store.getState().isDirty).toBe(false);
        expect(editor.statuses.at(-1)?.phase).toBe("saved");
    });

    it("sends a drag as a move and a new step without a rev", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        editor.store.getState().setNodes(editor.store.getState().nodes.map((node) => (node.id === "a" ? { ...node, position: { x: 50, y: 60 } } : node)));
        editor.store.getState().addNode("text", { x: 5, y: 5 });
        await pause();

        const [save] = server.saves;

        expect(save?.patch?.moveNodes).toEqual([{ id: "a", position: { x: 50, y: 60 } }]);
        expect(save?.patch?.putNodes).toHaveLength(1);
        expect(save?.patch?.putNodes?.[0]).not.toHaveProperty("rev");
        expect(server.nodes.find((node) => node.id === "a")?.rev).toBe(0);
    });

    it("keeps the second save small: a step that is saved is not sent again", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "b", "one");
        await pause();
        typeInto(editor.store, "c", "two");
        await pause();

        expect(server.saves.map((save) => save.patch?.putNodes?.map((node) => node.id))).toEqual([["b"], ["c"]]);
    });
});

describe("two tabs on one workflow", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    it("keeps the work of both tabs when they change different steps, and shows each the other's", async () => {
        const server = new FakeServer(graph());
        const first = openEditor(server, useWorkflowStore);
        const second = openEditor(server, await freshStore());

        first.store.getState().selectNode("a");
        first.store.getState().setViewport({ x: 30, y: 40, zoom: 2 });
        typeInto(first.store, "a", "from the first");
        typeInto(second.store, "c", "from the second");
        await pause();

        expect(labelOn(server, "a")).toBe("from the first");
        expect(labelOn(server, "c")).toBe("from the second");
        expect(nodesOf(first.store).map((node) => node.label)).toEqual(["from the first", "beta", "from the second"]);
        expect(nodesOf(second.store).map((node) => node.label)).toEqual(["from the first", "beta", "from the second"]);
        // Nothing of the canvas was replaced: the selection and the view are as they were.
        expect(first.store.getState().selectedNodeId).toBe("a");
        expect(first.store.getState().viewport).toEqual({ x: 30, y: 40, zoom: 2 });
        expect(first.store.getState().isDirty).toBe(false);
        expect(second.store.getState().isDirty).toBe(false);
    });

    it("merges a change that arrives while this tab has unsaved work, and does not mark that work as saved", async () => {
        const server = new FakeServer(graph());
        const first = openEditor(server, useWorkflowStore);

        typeInto(first.store, "a", "unsaved here");
        server.put(step("c", "saved there", { position: { x: 400, y: 0 } }));

        expect(nodesOf(first.store).map((node) => node.label)).toEqual(["unsaved here", "beta", "saved there"]);
        expect(first.store.getState().isDirty).toBe(true);
        expect(labelOn(server, "a")).toBe("alpha");

        await pause();

        expect(labelOn(server, "a")).toBe("unsaved here");
        expect(first.store.getState().isDirty).toBe(false);
    });

    it("takes a step another tab added or removed, with its wires", async () => {
        const server = new FakeServer(graph());
        const first = openEditor(server, useWorkflowStore);

        server.put(step("d", "delta"));
        server.savePatch(server.revision, { putEdges: [wire("w2", "c", "d")] });
        server.removeStep("b");

        expect(first.store.getState().nodes.map((node) => node.id)).toEqual(["a", "c", "d"]);
        expect(first.store.getState().edges.map((edge) => edge.id)).toEqual(["w2"]);
        expect(first.store.getState().isDirty).toBe(false);
    });

    it("lets a move made here stand over a move made there, and takes a move made there of a step not moved here", async () => {
        const server = new FakeServer(graph());
        const first = openEditor(server, useWorkflowStore);

        first.store.getState().setNodes(first.store.getState().nodes.map((node) => (node.id === "a" ? { ...node, position: { x: 1, y: 1 } } : node)));
        server.savePatch(server.revision, {
            moveNodes: [
                { id: "a", position: { x: 9, y: 9 } },
                { id: "c", position: { x: 77, y: 0 } },
            ],
        });

        expect(first.store.getState().nodes.find((node) => node.id === "a")?.position).toEqual({ x: 1, y: 1 });
        expect(first.store.getState().nodes.find((node) => node.id === "c")?.position).toEqual({ x: 77, y: 0 });

        await pause();

        expect(server.nodes.find((node) => node.id === "a")?.position).toEqual({ x: 1, y: 1 });
    });
});

describe("a step changed in both tabs", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    const conflicting = () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "b", "mine");
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));

        return { editor, server };
    };

    it("is shown as a conflict at once, keeps the person's version on the canvas and saves the rest meanwhile", async () => {
        const { editor, server } = conflicting();

        expect(editor.engine.flush).toBeDefined();
        expect(editor.statuses.at(-1)?.conflicts).toEqual([expect.objectContaining({ id: "b", kind: "edited", theirs: expect.objectContaining({ id: "b" }) })]);
        expect(nodesOf(editor.store).find((node) => node.id === "b")?.label).toBe("mine");

        typeInto(editor.store, "a", "other step");
        await pause();

        expect(labelOn(server, "a")).toBe("other step");
        expect(labelOn(server, "b")).toBe("theirs");
        expect(editor.store.getState().isDirty).toBe(true);
    });

    it("keep mine sends the step again with the current rev", async () => {
        const { editor, server } = conflicting();

        editor.engine.resolve("b", "mine");
        await pause(0);

        expect(labelOn(server, "b")).toBe("mine");
        expect(server.saves.at(-1)?.patch?.putNodes).toEqual([expect.objectContaining({ id: "b", rev: 1 })]);
        expect(server.nodes.find((node) => node.id === "b")?.rev).toBe(2);
        expect(editor.statuses.at(-1)?.conflicts).toEqual([]);
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("use theirs puts their step on the canvas and keeps the selection", async () => {
        const { editor, server } = conflicting();

        editor.store.getState().selectNode("b");
        editor.engine.resolve("b", "theirs");
        await pause(0);

        expect(nodesOf(editor.store).find((node) => node.id === "b")?.label).toBe("theirs");
        expect(editor.store.getState().selectedNodeId).toBe("b");
        expect(labelOn(server, "b")).toBe("theirs");
        expect(editor.store.getState().isDirty).toBe(false);
        expect(editor.statuses.at(-1)?.conflicts).toEqual([]);
    });

    it("is also found when the save is what meets the other tab's change first", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "b", "mine");
        // The other tab's save reaches the server, and the push to this tab has not arrived yet.
        const late = server.subscribe(() => undefined);

        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));
        late();
        await pause();

        expect(labelOn(server, "b")).toBe("theirs");
        expect(editor.statuses.at(-1)?.conflicts.map((conflict) => conflict.id)).toEqual(["b"]);
    });

    it("asks the person when the other tab removed the step this tab changed, and 'use theirs' removes it here", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "c", "edited");
        server.removeStep("c");

        expect(editor.statuses.at(-1)?.conflicts).toEqual([expect.objectContaining({ id: "c", kind: "edited", theirs: null })]);
        expect(editor.store.getState().nodes.map((node) => node.id)).toContain("c");

        editor.engine.resolve("c", "theirs");

        expect(editor.store.getState().nodes.map((node) => node.id)).not.toContain("c");
    });

    it("brings a step back on 'keep mine' when the other tab removed it", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "c", "edited");
        server.removeStep("c");
        editor.engine.resolve("c", "mine");
        await pause(0);

        expect(labelOn(server, "c")).toBe("edited");
    });

    it("shows a step this tab removed when the other tab changed it, and the wires the server kept", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        editor.store.getState().deleteNode("b");
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));

        expect(editor.statuses.at(-1)?.conflicts).toEqual([expect.objectContaining({ id: "b", kind: "removed" })]);
        expect(editor.store.getState().nodes.map((node) => node.id)).toContain("b");
        expect(editor.store.getState().edges.map((edge) => edge.id)).toEqual(["w1"]);

        editor.engine.resolve("b", "mine");
        await pause(0);

        expect(server.nodes.map((node) => node.id)).toEqual(["a", "c"]);
        expect(server.edges).toEqual([]);
    });

    it("lets a save find the conflict when the answer names a step that changed meanwhile", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "b", "mine");
        // The change reaches the server before this tab's save and is not pushed to this tab.
        const silent = new FakeServer(graph());

        silent.revision = server.revision;
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));
        await pause();

        expect(labelOn(server, "b")).toBe("theirs");
        expect(editor.statuses.at(-1)?.conflicts.map((conflict) => conflict.id)).toEqual(["b"]);
        expect(editor.store.getState().isDirty).toBe(true);
    });
});

describe("what waits for a choice", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    it("is kept as the person has it now, not as it was when the conflict appeared: typing on in the step after it, then leaving", async () => {
        const server = new FakeServer(graph());
        let kept: HeldStep[] = [];
        const editor = openEditor(server, useWorkflowStore, {
            onHeld: (_project, held) => {
                kept = held;
            },
        });

        typeInto(editor.store, "b", "mine");
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));

        expect(kept.map((item) => (item.mine?.data as { label: string }).label)).toEqual(["mine"]);

        typeInto(editor.store, "b", "mine, and more");
        await pause();

        expect(kept.map((item) => (item.mine?.data as { label: string }).label)).toEqual(["mine, and more"]);

        typeInto(editor.store, "b", "mine, and even more");
        editor.engine.dispose();

        expect(kept.map((item) => (item.mine?.data as { label: string }).label)).toEqual(["mine, and even more"]);
    });

    it("keeps the wires of the step with it: after a reload, 'keep mine' on a step the other tab removed brings its wires back too", async () => {
        const server = new FakeServer(graph());
        let kept: HeldStep[] = [];
        const editor = openEditor(server, useWorkflowStore, {
            onHeld: (_project, held) => {
                kept = held;
            },
        });

        typeInto(editor.store, "b", "edited");
        server.removeStep("b");

        expect(kept.map((item) => item.id)).toEqual(["b"]);

        editor.engine.dispose();
        forgetLefts();

        const again = openEditor(server, await freshStore());

        again.engine.restoreHeld(kept);
        again.engine.resolve("b", "mine");
        await pause();

        expect(labelOn(server, "b")).toBe("edited");
        expect(server.edges.map((edge) => edge.id)).toEqual(["w1"]);
    });

    it("'use theirs' takes the wires as they have them: a wire they removed does not come back", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "b", "mine");
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));
        server.savePatch(server.revision, { removeEdges: ["w1"] });

        expect(editor.store.getState().edges.map((edge) => edge.id)).toEqual(["w1"]);

        editor.engine.resolve("b", "theirs");
        await pause();

        expect(editor.store.getState().edges).toEqual([]);
        expect(server.edges).toEqual([]);
        expect(editor.store.getState().isDirty).toBe(false);
    });
});

describe("a group removed in the other tab", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    const grouped = () => {
        const group = step("g", "Group", { position: { x: 0, y: 0 }, type: "group" });

        return {
            edges: [],
            nodes: [group, step("a", "alpha", { parentId: "g", position: { x: 10, y: 10 } }), step("b", "beta", { parentId: "g", position: { x: 20, y: 60 } })],
        };
    };

    it("does not delete the step the other tab edited meanwhile: deleting the group is a conflict over that step", async () => {
        const server = new FakeServer(grouped());
        const first = openEditor(server, useWorkflowStore);
        const second = openEditor(server, await freshStore(), { listen: false });

        typeInto(first.store, "a", "edited in the group");
        await pause();

        // The second tab has not been told, and deletes the group with what is in it.
        second.store.getState().deleteNode("g");
        await pause(10_000);

        expect(labelOn(server, "a")).toBe("edited in the group");
        expect(second.statuses.at(-1)?.conflicts.map((conflict) => conflict.id)).toEqual(["a"]);
        expect(second.store.getState().nodes.map((node) => node.id)).toContain("a");
    });

    it("does not show old text as saved when the other tab edited a step of a group that is taken apart here", async () => {
        const server = new FakeServer(grouped());
        const first = openEditor(server, useWorkflowStore);
        const second = openEditor(server, await freshStore(), { listen: false });

        typeInto(first.store, "a", "edited in the group");
        await pause();

        second.store.getState().ungroupNode("g");
        await pause(10_000);

        expect(labelOn(server, "a")).toBe("edited in the group");
        expect(second.statuses.at(-1)?.conflicts.map((conflict) => conflict.id)).toEqual(["a"]);
        expect(second.store.getState().isDirty).toBe(true);
    });
});

describe("one save path", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    it("saves now on a flush, and says so when it cannot", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "now");

        expect(await editor.engine.flush()).toEqual({ ok: true });
        expect(labelOn(server, "a")).toBe("now");

        typeInto(editor.store, "c", "later");
        server.failures = 1;

        expect(await editor.engine.flush()).toEqual({ ok: false, reason: "failed" });
        expect(editor.store.getState().isDirty).toBe(true);
    });

    it("waits for a save on its way and then saves what was changed meanwhile", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "one");

        const first = editor.engine.flush();

        typeInto(editor.store, "c", "two");

        const second = editor.engine.flush();

        expect(await first).toEqual({ ok: true });
        expect(await second).toEqual({ ok: true });
        expect(labelOn(server, "a")).toBe("one");
        expect(labelOn(server, "c")).toBe("two");
    });

    it("does not say a flush worked while a conflict waits for a choice", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "b", "mine");
        server.put(step("b", "theirs", { position: { x: 200, y: 0 } }));

        expect(await editor.engine.flush()).toEqual({ ok: false, reason: "conflict" });
    });

    it("sends what is unsaved when the page is left, from the workflow it was made in", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "last words");
        editor.engine.dispose();
        // The canvas is taken over by the next workflow at once.
        editor.store.getState().loadContent({ edges: [], nodes: [] });
        await pause(0);

        expect(labelOn(server, "a")).toBe("last words");
        expect(editor.store.getState().nodes).toEqual([]);
    });

    it("lets a save that is under way when the workflow is switched end on the old workflow", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "one");

        const flushed = editor.engine.flush();

        editor.engine.dispose();
        editor.store.getState().loadContent({ edges: [], nodes: [{ data: { label: "other" }, id: "z", position: { x: 0, y: 0 }, type: "text" } as never] });
        await flushed;

        expect(labelOn(server, "a")).toBe("one");
        expect(editor.store.getState().nodes.map((node) => node.id)).toEqual(["z"]);
        expect(editor.store.getState().isDirty).toBe(false);
    });
});

describe("a save that fails", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    it("is tried again after a growing delay, says when, and gives up nothing", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore, { retryFirstMs: 1000, retryMaxMs: 5000 });
        const now = Date.now();

        server.failures = 4;
        typeInto(editor.store, "a", "stubborn");
        await pause();

        expect(editor.statuses.at(-1)).toMatchObject({ attempt: 1, phase: "retrying", retryAt: now + SAVE_AFTER_MS + 1000 });
        expect(editor.store.getState().isDirty).toBe(true);

        await pause(1000);

        expect(editor.statuses.at(-1)).toMatchObject({ attempt: 2, phase: "retrying", retryAt: now + SAVE_AFTER_MS + 1000 + 2000 });

        await pause(2000);

        expect(editor.statuses.at(-1)).toMatchObject({ attempt: 3, phase: "retrying" });

        await pause(4000);

        expect(editor.statuses.at(-1)).toMatchObject({ attempt: 4, phase: "retrying", retryAt: expect.any(Number) });

        // The fifth delay is capped.
        await pause(5000);

        expect(labelOn(server, "a")).toBe("stubborn");
        expect(editor.statuses.at(-1)?.phase).toBe("saved");
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("saves at once on Ctrl+S while it waits, and changes made while it waits go with the next try", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        server.failures = 1;
        typeInto(editor.store, "a", "one");
        await pause();
        typeInto(editor.store, "c", "two");

        expect(await editor.engine.flush()).toEqual({ ok: true });
        expect(labelOn(server, "a")).toBe("one");
        expect(labelOn(server, "c")).toBe("two");
    });

    it("stops for an answer that no try mends", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        server.savePatch = () => {
            throw Object.assign(new Error("denied"), { code: "FORBIDDEN" });
        };
        typeInto(editor.store, "a", "no");
        await pause();

        expect(editor.statuses.at(-1)?.phase).toBe("failed");
        expect(editor.store.getState().isDirty).toBe(true);
    });

    it("does not duplicate or conflict with itself when the answer was lost and the save is sent again", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        server.lostAnswers = 1;
        typeInto(editor.store, "a", "edited");
        editor.store.getState().addNode("text", { x: 1, y: 1 }, { label: "new" });
        editor.store.getState().deleteNode("c");
        await pause();
        await pause(1000);

        expect(editor.statuses.at(-1)?.conflicts).toEqual([]);
        expect(server.nodes.map((node) => node.id).toSorted(byText)).toEqual(
            editor.store
                .getState()
                .nodes.map((node) => node.id)
                .toSorted(byText),
        );
        expect(labelOn(server, "a")).toBe("edited");
        expect(editor.store.getState().isDirty).toBe(false);
    });
});

describe("a tab that was away", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    it("keeps its changes and sends them against the new graph when it comes back", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);
        const asleep = server.subscribe(() => undefined);

        // It sleeps: nothing reaches it while the others save.
        editor.engine.dispose();

        const back = openEditor(server, await freshStore());

        typeInto(back.store, "a", "made while asleep");
        server.put(step("c", "made meanwhile", { position: { x: 400, y: 0 } }));
        asleep();
        await pause();

        expect(labelOn(server, "a")).toBe("made while asleep");
        expect(labelOn(server, "c")).toBe("made meanwhile");
    });

    it("loads the graph and merges its own changes when it is more than the allowed revisions behind", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        // This tab hears nothing for 150 saves of somebody else's.
        const deaf = vi.spyOn(editor.engine, "receive").mockImplementation(() => undefined);

        for (let index = 0; index < 150; index += 1) {
            server.put(step("c", `edit ${String(index)}`, { position: { x: 400, y: 0 } }));
        }

        deaf.mockRestore();
        typeInto(editor.store, "a", "mine");
        await pause();

        expect(labelOn(server, "a")).toBe("mine");
        expect(labelOn(server, "c")).toBe("edit 149");
        expect(nodesOf(editor.store).find((node) => node.id === "c")?.label).toBe("edit 149");
        expect(editor.store.getState().isDirty).toBe(false);
    });
});

describe("a tab from before patches", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    /** What a tab that sends whole graphs does: the graph as it has it, with one step changed. */
    const legacySave = (server: FakeServer, id: string, label: string): void => {
        const { edges, nodes } = server.read();

        server.saveWhole({
            edges,
            nodes: nodes.map(({ rev: _rev, ...node }) => (node.id === id ? { ...node, data: { label } } : node)),
        } as never);
    };

    it("is taken in as changes of the steps that differ, and the steps it did not change keep their revs", async () => {
        const server = new FakeServer(graph());
        const fresh = openEditor(server, useWorkflowStore);

        legacySave(server, "a", "from the old tab");

        expect(nodesOf(fresh.store).map((node) => node.label)).toEqual(["from the old tab", "beta", "gamma"]);

        typeInto(fresh.store, "c", "from the new tab");
        await pause();

        expect(labelOn(server, "c")).toBe("from the new tab");
        expect(labelOn(server, "a")).toBe("from the old tab");
        expect(fresh.statuses.at(-1)?.conflicts).toEqual([]);
    });

    it("replaces what the new tab saved while it had a step changed too, and the new tab asks which to keep", async () => {
        const server = new FakeServer(graph());
        const fresh = openEditor(server, useWorkflowStore);

        typeInto(fresh.store, "a", "new one");
        legacySave(server, "a", "old one");

        expect(fresh.statuses.at(-1)?.conflicts.map((conflict) => conflict.id)).toEqual(["a"]);
        expect(nodesOf(fresh.store)[0]?.label).toBe("new one");
    });
});

describe("wires that cannot be sent", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    it("does not stall the save on a wire to a step that is not on the canvas", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        editor.store.setState({ edges: [...editor.store.getState().edges, wire("dangling", "a", "gone")] });
        typeInto(editor.store, "c", "saved all the same");

        expect(await editor.engine.flush()).toEqual({ ok: true });
        expect(labelOn(server, "c")).toBe("saved all the same");
        expect(server.edges.map((edge) => edge.id)).toEqual(["w1"]);
    });

    it("does not send again a wire the server dropped because another tab removed its step, and takes the removal when it arrives", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore, { listen: false });

        // Another tab removes step c; its push has not reached this tab.
        server.removeStep("c");
        editor.store.setState({ edges: [...editor.store.getState().edges, wire("w2", "b", "c")] });

        expect(await editor.engine.flush()).toEqual({ ok: true });
        expect(server.saves.filter((save) => save.kind === "patch")).toHaveLength(2);

        editor.engine.receive(server.read());

        expect(editor.store.getState().nodes.map((node) => node.id)).toEqual(["a", "b"]);
        expect(editor.store.getState().edges.map((edge) => edge.id)).toEqual(["w1"]);
        expect(editor.store.getState().isDirty).toBe(false);
    });
});

describe("a workflow that is left while it is still saving", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    it("never reads the next workflow's canvas for a save that was waiting to be tried again", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        server.failures = 1;
        typeInto(editor.store, "a", "stuck");
        await pause();

        expect(editor.statuses.at(-1)?.phase).toBe("retrying");

        editor.engine.dispose();
        editor.store.getState().loadContent({ edges: [], nodes: [{ data: { label: "other" }, id: "z", position: { x: 0, y: 0 }, type: "text" } as never] });
        await pause(10_000);

        expect(labelOn(server, "a")).toBe("stuck");
        expect(server.nodes.map((node) => node.id)).toEqual(["a", "b", "c"]);
        expect(editor.store.getState().nodes.map((node) => node.id)).toEqual(["z"]);
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("sends the newer canvas after a save that is on its way, never before it", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "one");

        const flushed = editor.engine.flush();

        typeInto(editor.store, "a", "two");
        editor.engine.dispose();
        editor.store.getState().loadContent({ edges: [], nodes: [] });
        await flushed;
        await pause(0);

        expect(labelOn(server, "a")).toBe("two");
        expect(server.saves.map((save) => (save.patch?.putNodes?.[0]?.data as { label: string }).label)).toEqual(["one", "two"]);
    });
});

describe("big changes", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    const many = (count: number, prefix: string): SavedNode[] =>
        Array.from({ length: count }, (_unused, index) => step(`${prefix}${String(index)}`, `${prefix}${String(index)}`));

    it("sends an import of more than a thousand steps as several saves, each within the limit, and ends with the same graph", async () => {
        const server = new FakeServer({ nodes: [step("a", "alpha")] });
        const editor = openEditor(server, useWorkflowStore);
        const imported = many(2500, "n");
        const wires = imported.slice(1).map((node, index) => wire(`e${String(index)}`, `n${String(index)}`, node.id));

        editor.store.getState().importContent({ edges: wires as never, nodes: imported as never });
        await pause(30_000);

        expect(server.saves.length).toBeGreaterThan(2);
        expect(server.saves.every((save) => Object.values(save.patch ?? {}).every((items) => !Array.isArray(items) || items.length <= MAX_ITEMS))).toBe(true);
        expect(server.nodes.map((node) => node.id).toSorted(byText)).toEqual(imported.map((node) => node.id).toSorted(byText));
        expect(server.edges).toHaveLength(wires.length);
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("saves 'delete all' as removals, split", async () => {
        const server = new FakeServer({ nodes: many(1200, "n") });
        const editor = openEditor(server, useWorkflowStore);

        editor.store.getState().setNodes([]);
        await pause(30_000);

        expect(server.nodes).toEqual([]);
        expect(server.saves.length).toBeGreaterThanOrEqual(2);
    });

    it("saves group, ungroup, paste and duplicate as patches that the server takes", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);
        const { groupNodes, ungroupNode, duplicateNode, selectNode, copySelectedNodes, pasteNodes } = editor.store.getState();
        const group = groupNodes(["a", "b"]);

        await pause();

        expect(server.nodes.find((node) => node.id === "a")?.parentId).toBe(group);
        expect(server.nodes.find((node) => node.id === group)?.type).toBe("group");

        duplicateNode("c");
        selectNode("c");
        copySelectedNodes();
        pasteNodes({ x: 10, y: 10 });
        await pause();

        expect(server.nodes).toHaveLength(6);

        ungroupNode(group);
        await pause();

        expect(server.nodes.find((node) => node.id === "a")?.parentId).toBeUndefined();
        expect(server.nodes.some((node) => node.id === group)).toBe(false);
        expect(server.nodes.map((node) => node.id).toSorted(byText)).toEqual(
            editor.store
                .getState()
                .nodes.map((node) => node.id)
                .toSorted(byText),
        );
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("saves what a template or a generated workflow brings, which the old save never did", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        editor.store.getState().importContent({ edges: [], nodes: many(3, "t") as never });
        await pause();

        expect(server.nodes.map((node) => node.id).toSorted(byText)).toEqual(["t0", "t1", "t2"]);
    });
});

describe("a workflow of hundreds of steps", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    it("finds what changed by reading the steps that changed, not all of them, while a step is dragged", async () => {
        const server = new FakeServer({ nodes: Array.from({ length: 400 }, (_unused, index) => step(`n${String(index)}`, `step ${String(index)}`)) });
        const editor = openEditor(server, useWorkflowStore);

        // The first look at a loaded graph reads every step; what is saved is remembered.
        await editor.engine.flush();

        const reads = vi.spyOn(JSON, "stringify");

        for (let x = 1; x <= 60; x += 1) {
            editor.store.getState().setNodes(editor.store.getState().nodes.map((node) => (node.id === "n7" ? { ...node, position: { x, y: 0 } } : node)));
        }

        expect(reads).not.toHaveBeenCalled();

        await editor.engine.flush();

        // One step was moved: its two copies are read, and the merge on each side reads the graph as a whole a few times, never a step at a time.
        expect(reads.mock.calls.length).toBeLessThan(40);
        expect(server.nodes.find((node) => node.id === "n7")?.position).toEqual({ x: 60, y: 0 });

        reads.mockRestore();
    });
});

describe("a refusal that names a group this tab never saw", () => {
    it("reads the graph again, so the step has its group and the canvas shows it", async () => {
        const server = new FakeServer(graph());
        const first = openEditor(server, useWorkflowStore);
        const second = openEditor(server, await freshStore(), { listen: false });

        first.store.getState().groupNodes(["a", "b"]);
        await pause();

        // The second tab has not been told about the group when it saves the step that is in it now.
        typeInto(second.store, "a", "mine");
        await pause(10_000);

        const ids = new Set(second.store.getState().nodes.map((node) => node.id));

        expect(second.store.getState().nodes.some((node) => node.type === "group")).toBe(true);
        expect(second.store.getState().nodes.every((node) => node.parentId === undefined || ids.has(node.parentId))).toBe(true);
        expect(second.statuses.at(-1)?.conflicts.map((conflict) => conflict.id)).toEqual(["a"]);
    });
});

describe("a save whose answer was lost", () => {
    const stepsOn = (server: FakeServer): string[] => server.nodes.map((node) => node.id);

    it("is asked about before anything else is said: a step added and deleted again is not left on the server", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore, { listen: false });

        server.lostAnswers = 1;

        const added = editor.store.getState().addNode("text", { x: 0, y: 300 }, { label: "new" });

        expect(await editor.engine.flush()).toMatchObject({ ok: false });
        expect(stepsOn(server)).toContain(added);

        editor.store.getState().deleteNode(added);

        expect(await editor.engine.flush()).toEqual({ ok: true });
        expect(stepsOn(server)).not.toContain(added);
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("is taken for the person's own when it comes back as a push: what was typed since is not a conflict with oneself", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore, { listen: false });

        server.lostAnswers = 1;
        typeInto(editor.store, "a", "first");
        await pause();
        typeInto(editor.store, "a", "second");
        editor.engine.receive(server.read());
        await pause(10_000);

        expect(editor.statuses.flatMap((status) => status.conflicts)).toEqual([]);
        expect(labelOn(server, "a")).toBe("second");
        expect(editor.store.getState().isDirty).toBe(false);
    });
});

describe("a workflow that is left and opened again", () => {
    it("takes back the save that was still trying, so the old copy never arrives after newer work", async () => {
        const server = new FakeServer(graph());
        const first = openEditor(server, useWorkflowStore);

        server.failures = 2;
        typeInto(first.store, "a", "old");
        await pause();

        expect(first.statuses.at(-1)?.phase).toBe("retrying");

        first.engine.dispose();

        const second = openEditor(server, useWorkflowStore);

        expect(labelsOfCanvas(second.store)).toEqual(["old", "beta", "gamma"]);
        expect(second.store.getState().isDirty).toBe(true);

        typeInto(second.store, "a", "new");
        await pause(30_000);

        expect(labelOn(server, "a")).toBe("new");
        const sentLabels = server.saves.flatMap((save) => (save.patch?.putNodes ?? []).map((node) => (node.data as { label: string }).label));

        // The old copy was taken back, not sent after the newer: what went out after "new" is never "old" again.
        expect(sentLabels.lastIndexOf("old")).toBeLessThan(sentLabels.lastIndexOf("new"));
        expect(sentLabels.at(-1)).toBe("new");
        expect(second.store.getState().isDirty).toBe(false);
    });

    it("does not let a slow save of the old copy win over newer work, and does not take it for another tab's", async () => {
        const server = new FakeServer(graph());
        const first = openEditor(server, useWorkflowStore);
        const release = server.hold();

        typeInto(first.store, "a", "old");
        first.engine.dispose();
        await pause(10);

        // The old request is out and slow; the person comes back, edits and saves.
        const second = openEditor(server, useWorkflowStore);

        typeInto(second.store, "a", "new");
        await pause(10_000);

        expect(labelOn(server, "a")).toBe("new");

        release();
        await pause(10_000);

        expect(labelOn(server, "a")).toBe("new");
        expect(labelsOfCanvas(second.store)[0]).toBe("new");
        expect(second.store.getState().isDirty).toBe(false);
        expect(second.statuses.at(-1)?.phase).toBe("saved");
        expect(second.statuses.flatMap((status) => status.conflicts)).toEqual([]);
    });

    it("takes the old save that lands while the person types on as their own, not as a conflict", async () => {
        const server = new FakeServer(graph());
        const first = openEditor(server, useWorkflowStore);
        const release = server.hold();

        typeInto(first.store, "a", "old");
        first.engine.dispose();
        await pause(10);

        const second = openEditor(server, useWorkflowStore);

        typeInto(second.store, "a", "new");
        release();
        await pause(10_000);

        expect(labelOn(server, "a")).toBe("new");
        expect(labelsOfCanvas(second.store)[0]).toBe("new");
        expect(second.statuses.flatMap((status) => status.conflicts)).toEqual([]);
        expect(second.store.getState().isDirty).toBe(false);
    });

    it("sends nothing of a workflow that was left while the device is offline, and sends it when it is back", async () => {
        const server = new FakeServer(graph());
        let online = false;
        const editor = openEditor(server, useWorkflowStore, { isOnline: () => online });

        typeInto(editor.store, "a", "offline");
        editor.engine.dispose();
        await pause(5000);

        expect(server.saves).toHaveLength(0);

        online = true;
        await pause(40_000);

        expect(labelOn(server, "a")).toBe("offline");
    });

    it("keeps what it does not know of a save that is still out across several visits: a step added, left, deleted and left again is gone at the end", async () => {
        const server = new FakeServer(graph());
        const first = openEditor(server, useWorkflowStore, { listen: false });
        const release = server.hold();
        const added = first.store.getState().addNode("text", { x: 0, y: 300 }, { label: "new" });

        void first.engine.flush();
        await pause(10);
        first.engine.dispose();

        const second = openEditor(server, useWorkflowStore, { listen: false });

        second.store.getState().deleteNode(added);
        second.engine.dispose();

        const third = openEditor(server, useWorkflowStore, { listen: false });

        release();
        await pause(10_000);
        await third.engine.flush();

        expect(server.nodes.map((node) => node.id)).not.toContain(added);
        expect(third.store.getState().isDirty).toBe(false);
    });

    it("sends the removal when the push of a save that landed late shows the step the person has deleted since", async () => {
        const server = new FakeServer(graph());
        const first = openEditor(server, useWorkflowStore, { listen: false });
        const release = server.hold();
        const added = first.store.getState().addNode("text", { x: 0, y: 300 }, { label: "new" });

        void first.engine.flush();
        await pause(10);
        first.engine.dispose();

        const second = openEditor(server, useWorkflowStore, { listen: false });

        second.store.getState().deleteNode(added);
        await pause(10);
        second.engine.dispose();

        const third = openEditor(server, useWorkflowStore, { listen: false });

        await pause(10);
        release();
        await pause(10);
        third.engine.receive(server.read());
        await pause(10_000);

        expect(server.nodes.map((node) => node.id)).not.toContain(added);
        expect(third.store.getState().isDirty).toBe(false);
    });

    it("keeps trying for a workflow that was left, past the old limit of six tries, and says so when it can never be saved", async () => {
        const server = new FakeServer(graph());
        const failed = vi.fn();
        const editor = openEditor(server, useWorkflowStore, { onLeftFailed: failed, retryFirstMs: 1000, retryMaxMs: 2000 });

        server.failures = 12;
        typeInto(editor.store, "a", "patient");
        editor.engine.dispose();
        editor.store.getState().loadContent({ edges: [], nodes: [] });
        await pause(60_000);

        expect(labelOn(server, "a")).toBe("patient");
        expect(failed).not.toHaveBeenCalled();

        const refused = new FakeServer(graph());
        const other = openEditor(refused, useWorkflowStore, { onLeftFailed: failed });

        refused.savePatch = () => {
            throw Object.assign(new Error("denied"), { code: "FORBIDDEN" });
        };
        typeInto(other.store, "a", "never");
        other.engine.dispose();
        await pause(1000);

        expect(failed).toHaveBeenCalledWith("p1");
    });
});

describe("saving while the person keeps editing", () => {
    it("does not send more often than the minimum interval, and saves the last edit", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore, { minIntervalMs: 4000 });

        // An edit every two seconds for half a minute: each one waits out the pause, which is shorter than the interval.
        for (let tick = 0; tick < 15; tick += 1) {
            typeInto(editor.store, "a", `edit ${String(tick)}`);
            await pause(2000);
        }

        expect(server.saves.length).toBeLessThanOrEqual(8);

        await pause(10_000);

        expect(labelOn(server, "a")).toBe("edit 14");
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("waits as long as the server says when it limits the account, says so to Run, and keeps the edit", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        server.throttle = { retryAfterMs: 42_000, times: 1 };
        typeInto(editor.store, "a", "limited");
        await pause();

        expect(editor.statuses.at(-1)).toMatchObject({ phase: "retrying", retryAt: Date.now() + 42_000 });
        expect(await editor.engine.flush()).toEqual({ ok: false, reason: "limited" });
        expect(server.saves).toHaveLength(0);

        await pause(41_000);

        expect(server.saves).toHaveLength(0);

        await pause(1500);

        expect(labelOn(server, "a")).toBe("limited");
        expect(editor.statuses.at(-1)?.phase).toBe("saved");
    });
});

describe("what another tab saved while this one was saving", () => {
    it("is shown once the save is over, not dropped while the page says saved", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "mine");
        // The other tab's save lands after ours and is pushed before the answer to ours.
        server.afterNextSave = () => {
            server.put(step("c", "theirs", { position: { x: 400, y: 0 } }));
        };

        const saving = editor.engine.flush();

        await saving;

        expect(labelsOfCanvas(editor.store)).toEqual(["mine", "beta", "theirs"]);
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("is shown at once while the person has typed something, and the canvas ends saved when they undo it", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "typed");
        server.put(step("c", "theirs", { position: { x: 400, y: 0 } }));

        expect(labelsOfCanvas(editor.store)).toEqual(["typed", "beta", "theirs"]);

        typeInto(editor.store, "a", "alpha");
        await pause();

        expect(labelsOfCanvas(editor.store)).toEqual(["alpha", "beta", "theirs"]);
        expect(editor.store.getState().isDirty).toBe(false);
        expect(server.saves.filter((save) => save.patch?.putNodes !== undefined)).toHaveLength(1);
    });
});

describe("offline", () => {
    it("is a state of its own, refuses Run with that reason, and saves when the network is back", async () => {
        const server = new FakeServer(graph());
        let online = false;
        const editor = openEditor(server, useWorkflowStore, { isOnline: () => online });

        typeInto(editor.store, "a", "in a tunnel");
        await pause();

        expect(editor.statuses.at(-1)?.phase).toBe("offline");
        expect(await editor.engine.flush()).toEqual({ ok: false, reason: "offline" });
        expect(server.saves).toHaveLength(0);

        online = true;
        editor.engine.setOnline(true);
        await pause(0);

        expect(labelOn(server, "a")).toBe("in a tunnel");
        expect(editor.statuses.at(-1)?.phase).toBe("saved");
    });

    it("stops saying 'saving' when the network goes while a call is parked", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "parked");

        const parked = editor.engine.flush();

        editor.engine.setOnline(false);

        expect(editor.statuses.at(-1)?.phase).toBe("offline");

        await parked;
    });
});

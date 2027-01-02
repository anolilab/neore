import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useWorkflowStore } from "../stores/workflow-store";
import { closeEditors, FakeServer, freshStore, labelsOf, openEditor, step, typeInto } from "./sync-test-kit";

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

const SAVE_AFTER_MS = 1500;

const pause = async (ms = SAVE_AFTER_MS): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
};

const graph = () => {
    return { edges: [], nodes: [step("a", "alpha"), step("b", "beta", { position: { x: 200, y: 0 } }), step("c", "gamma", { position: { x: 400, y: 0 } })] };
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    closeEditors();
    vi.useRealTimers();
});

describe("one save path", () => {
    it("saves after the pause, and the canvas counts as saved once the server has it", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "one");

        expect(editor.statuses.at(-1)?.phase).toBe("pending");

        await pause();

        expect(server.labelOf("a")).toBe("one");
        expect(editor.store.getState().isDirty).toBe(false);
        expect(editor.statuses.at(-1)?.phase).toBe("saved");
    });

    it("saves now on a flush, and says so when it cannot", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "now");

        expect(await editor.engine.flush()).toEqual({ ok: true });
        expect(server.labelOf("a")).toBe("now");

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
        expect(server.labelOf("a")).toBe("one");
        expect(server.labelOf("c")).toBe("two");
    });

    it("saves a template, a generated workflow or an import, which the old save never did", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        editor.store.getState().importContent({ edges: [], nodes: [step("t0", "from a template")] });
        await pause();

        expect(server.content.nodes.map((node) => node.id)).toEqual(["t0"]);
    });
});

describe("leaving the page or opening another workflow", () => {
    it("sends what is unsaved, for the workflow it was made in, after the canvas is taken over", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "last words");
        editor.engine.dispose();
        editor.store.getState().loadContent({ edges: [], nodes: [step("z", "other")] });
        await pause(0);

        expect(server.labelOf("a")).toBe("last words");
        expect(server.saves.map((save) => save.projectId)).toEqual(["p1"]);
        expect(editor.store.getState().nodes.map((node) => node.id)).toEqual(["z"]);
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("keeps a save that is under way on the old workflow, and sends the newer canvas after it", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "one");

        const flushed = editor.engine.flush();

        typeInto(editor.store, "a", "two");
        editor.engine.dispose();
        editor.store.getState().loadContent({ edges: [], nodes: [step("z", "other")] });
        await flushed;
        await pause(0);

        expect(server.saves.map((save) => (save.content.nodes[0]?.data as { label: string }).label)).toEqual(["one", "two"]);
        expect(editor.store.getState().nodes.map((node) => node.id)).toEqual(["z"]);
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("never reads the next workflow's canvas for a save that was waiting to be tried again", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        server.failures = 1;
        typeInto(editor.store, "a", "stuck");
        await pause();

        expect(editor.statuses.at(-1)?.phase).toBe("retrying");

        editor.engine.dispose();
        editor.store.getState().loadContent({ edges: [], nodes: [step("z", "other")] });
        await pause(10_000);

        expect(server.labelOf("a")).toBe("stuck");
        expect(server.content.nodes.map((node) => node.id)).toEqual(["a", "b", "c"]);
        expect(editor.store.getState().nodes.map((node) => node.id)).toEqual(["z"]);
        expect(editor.store.getState().isDirty).toBe(false);
    });
});

describe("a save that fails", () => {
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

        expect(editor.statuses.at(-1)).toMatchObject({ attempt: 2, retryAt: now + SAVE_AFTER_MS + 1000 + 2000 });

        await pause(2000);
        await pause(4000);

        expect(editor.statuses.at(-1)).toMatchObject({ attempt: 4, phase: "retrying" });

        // The fifth delay is capped.
        await pause(5000);

        expect(server.labelOf("a")).toBe("stubborn");
        expect(editor.statuses.at(-1)?.phase).toBe("saved");
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("saves at once on Ctrl+S while it waits, with what was changed meanwhile", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        server.failures = 1;
        typeInto(editor.store, "a", "one");
        await pause();
        typeInto(editor.store, "c", "two");

        expect(await editor.engine.flush()).toEqual({ ok: true });
        expect(server.labelOf("a")).toBe("one");
        expect(server.labelOf("c")).toBe("two");
    });

    it("stops for an answer that no try mends", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        server.saveWhole = () => {
            throw Object.assign(new Error("denied"), { code: "FORBIDDEN" });
        };
        typeInto(editor.store, "a", "no");
        await pause();

        expect(editor.statuses.at(-1)?.phase).toBe("failed");
        expect(editor.store.getState().isDirty).toBe(true);
    });

    it("saves the same graph again when the answer was lost, without harm", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        server.lostAnswers = 1;
        typeInto(editor.store, "a", "edited");
        await pause();
        await pause(1000);

        expect(server.labelOf("a")).toBe("edited");
        expect(editor.store.getState().isDirty).toBe(false);
    });
});

describe("what another tab saved", () => {
    it("is taken in when this tab has nothing unsaved, and is not loaded again after this tab's own save", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "mine");
        await pause();

        // The save came back as the server wrote it: the same graph with its keys in another order.
        expect(labelsOf(editor.store)).toEqual(["mine", "beta", "gamma"]);

        editor.store.getState().selectNode("b");
        server.put(step("c", "theirs", { position: { x: 400, y: 0 } }));

        expect(labelsOf(editor.store)).toEqual(["mine", "beta", "theirs"]);
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("is left alone while this tab has unsaved changes: its next save replaces it, as it always did", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "mine, unsaved");
        server.put(step("c", "theirs", { position: { x: 400, y: 0 } }));

        expect(labelsOf(editor.store)).toEqual(["mine, unsaved", "beta", "gamma"]);

        await pause();

        expect(server.labelOf("c")).toBe("gamma");
        expect(server.labelOf("a")).toBe("mine, unsaved");
    });

    it("does not bring a second tab's copy of the store into this one", async () => {
        const server = new FakeServer(graph());
        const first = openEditor(server, useWorkflowStore);
        const second = openEditor(server, await freshStore());

        typeInto(first.store, "a", "from the first");
        await pause();

        expect(labelsOf(second.store)).toEqual(["from the first", "beta", "gamma"]);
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

        expect(labelsOf(second.store)).toEqual(["old", "beta", "gamma"]);
        expect(second.store.getState().isDirty).toBe(true);

        typeInto(second.store, "a", "new");
        await pause(30_000);

        expect(server.labelOf("a")).toBe("new");
        expect(server.saves.map((save) => (save.content.nodes[0]?.data as { label: string }).label)).not.toContain("old");
        expect(second.store.getState().isDirty).toBe(false);
    });

    it("does not let a slow save of the old copy land after newer work, on the server or the canvas", async () => {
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

        expect(server.saves).toHaveLength(0);

        release();
        await pause(10_000);

        expect(server.labelOf("a")).toBe("new");
        expect(labelsOf(second.store)[0]).toBe("new");
        expect(second.store.getState().isDirty).toBe(false);
        expect(second.statuses.at(-1)?.phase).toBe("saved");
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
        await pause(5000);

        expect(server.labelOf("a")).toBe("offline");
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

        expect(server.labelOf("a")).toBe("patient");
        expect(failed).not.toHaveBeenCalled();

        const refused = new FakeServer(graph());
        const other = openEditor(refused, useWorkflowStore, { onLeftFailed: failed });

        refused.saveWhole = () => {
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
        const editor = openEditor(server, useWorkflowStore);

        // An edit every two seconds for half a minute: each one waits out the pause, which is shorter than the interval.
        for (let tick = 0; tick < 15; tick += 1) {
            typeInto(editor.store, "a", `edit ${String(tick)}`);
            await pause(2000);
        }

        expect(server.saves.length).toBeLessThanOrEqual(8);

        await pause(10_000);

        expect(server.labelOf("a")).toBe("edit 14");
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

        expect(server.labelOf("a")).toBe("limited");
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

        expect(labelsOf(editor.store)).toEqual(["mine", "beta", "theirs"]);
        expect(editor.store.getState().isDirty).toBe(false);
    });

    it("is shown after the person typed something and undid it", async () => {
        const server = new FakeServer(graph());
        const editor = openEditor(server, useWorkflowStore);

        typeInto(editor.store, "a", "typed");
        server.put(step("c", "theirs", { position: { x: 400, y: 0 } }));

        expect(labelsOf(editor.store)).toEqual(["typed", "beta", "gamma"]);

        typeInto(editor.store, "a", "alpha");
        await pause();

        expect(labelsOf(editor.store)).toEqual(["alpha", "beta", "theirs"]);
        expect(editor.store.getState().isDirty).toBe(false);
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

        expect(server.labelOf("a")).toBe("in a tunnel");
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

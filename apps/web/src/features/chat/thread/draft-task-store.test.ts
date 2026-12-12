/**
 * The tasks being started from drafts, by composer: a close belongs to the form that issued it, a reset drops what was pending, and
 * one composer never touches another's request or form.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { useDraftTaskStore } from "./draft-task-store";

const ask = (owner: string, draft = owner) => {
    useDraftTaskStore.getState().ask({ draft, account: { epoch: 0, userId: "me" }, owner, projectId: undefined, trigger: null, userId: "me" });

    return useDraftTaskStore.getState().entries[owner]?.token ?? 0;
};

beforeEach(() => {
    useDraftTaskStore.setState({ entries: {}, epoch: 0, token: 0 });
});

describe("draft task store", () => {
    it("lets a late close from an earlier form leave the newer form open", () => {
        const first = ask("A");

        useDraftTaskStore.getState().open(first, "A", { instructions: "A" });
        // Form A is cancelled while its save is pending, and form B opens before A's close arrives.
        useDraftTaskStore.getState().close("A", first);

        const second = ask("A", "B");

        useDraftTaskStore.getState().open(second, "A", { instructions: "B" });
        useDraftTaskStore.getState().close("A", first);

        expect(useDraftTaskStore.getState().entries["A"]?.prefill?.instructions).toBe("B");
        useDraftTaskStore.getState().close("A", second);
        expect(useDraftTaskStore.getState().entries["A"]?.prefill).toBeUndefined();
    });

    it("ignores a result for a request that was reset", () => {
        const stale = ask("A");

        useDraftTaskStore.getState().reset();
        useDraftTaskStore.getState().open(stale, "A", { instructions: "A" });

        expect(useDraftTaskStore.getState().entries).toEqual({});
    });

    it("keeps pane A's open form when pane B opens its own", () => {
        const a = ask("A");

        useDraftTaskStore.getState().open(a, "A", { instructions: "from A" });

        const b = ask("B");

        useDraftTaskStore.getState().open(b, "B", { instructions: "from B" });

        expect(useDraftTaskStore.getState().entries["A"]?.prefill?.instructions).toBe("from A");
        expect(useDraftTaskStore.getState().entries["B"]?.prefill?.instructions).toBe("from B");
    });

    it("keeps pane B's pending request when pane A leaves", () => {
        ask("A");

        const b = ask("B");

        useDraftTaskStore.getState().detach("A");

        expect(useDraftTaskStore.getState().entries["A"]).toBeUndefined();
        expect(useDraftTaskStore.getState().isCurrent("B", b)).toBe(true);
        useDraftTaskStore.getState().open(b, "B", { instructions: "B" });
        expect(useDraftTaskStore.getState().entries["B"]?.prefill?.instructions).toBe("B");
    });

    it("empties every composer's entry on an account switch", () => {
        ask("A");
        ask("B");
        useDraftTaskStore.getState().reset();

        expect(useDraftTaskStore.getState().entries).toEqual({});
        expect(useDraftTaskStore.getState().epoch).toBe(1);
    });

    it("keeps the reason the prefill left something out with the open form", () => {
        const a = ask("A");

        useDraftTaskStore.getState().open(a, "A", { instructions: "A" }, "That project could not be read.");

        expect(useDraftTaskStore.getState().entries["A"]?.note).toBe("That project could not be read.");
    });
});

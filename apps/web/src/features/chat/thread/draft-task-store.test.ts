/**
 * The task being started from a draft: a close belongs to the form that issued it, and a reset drops what was pending.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { useDraftTaskStore } from "./draft-task-store";

beforeEach(() => {
    useDraftTaskStore.setState({
        prefill: undefined,
        prefillOwner: undefined,
        prefillToken: undefined,
        reading: false,
        readingOwner: undefined,
        request: undefined,
        token: 0,
    });
});

describe("draft task store", () => {
    it("lets a late close from an earlier form leave the newer form open", () => {
        const store = useDraftTaskStore.getState();

        store.ask({ draft: "A", owner: "A", projectId: undefined, userId: "me" });

        const first = useDraftTaskStore.getState().token;

        store.open(first, "A", { instructions: "A" });
        // Form A is cancelled while its save is pending, and form B opens before A's close arrives.
        useDraftTaskStore.getState().close(first);
        useDraftTaskStore.getState().ask({ draft: "B", owner: "A", projectId: undefined, userId: "me" });

        const second = useDraftTaskStore.getState().token;

        useDraftTaskStore.getState().open(second, "A", { instructions: "B" });
        useDraftTaskStore.getState().close(first);

        expect(useDraftTaskStore.getState().prefill?.instructions).toBe("B");
        useDraftTaskStore.getState().close(second);
        expect(useDraftTaskStore.getState().prefill).toBeUndefined();
    });

    it("ignores a result for a request that was reset", () => {
        useDraftTaskStore.getState().ask({ draft: "A", owner: "A", projectId: undefined, userId: "me" });

        const stale = useDraftTaskStore.getState().token;

        useDraftTaskStore.getState().reset();
        useDraftTaskStore.getState().open(stale, "A", { instructions: "A" });

        expect(useDraftTaskStore.getState().prefill).toBeUndefined();
    });

    it("detaches only what the leaving composer issued or shows", () => {
        useDraftTaskStore.getState().ask({ draft: "A", owner: "A", projectId: undefined, userId: "me" });

        const { token } = useDraftTaskStore.getState();

        useDraftTaskStore.getState().detach("B");
        useDraftTaskStore.getState().open(token, "A", { instructions: "A" });
        expect(useDraftTaskStore.getState().prefill?.instructions).toBe("A");

        useDraftTaskStore.getState().detach("B");
        expect(useDraftTaskStore.getState().prefill?.instructions).toBe("A");

        useDraftTaskStore.getState().detach("A");
        expect(useDraftTaskStore.getState().prefill).toBeUndefined();
    });
});

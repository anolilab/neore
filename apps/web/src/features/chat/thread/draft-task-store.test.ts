/**
 * The task being started from a draft: a close belongs to the form that issued it, and a reset drops what was pending.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { useDraftTaskStore } from "./draft-task-store";

beforeEach(() => {
    useDraftTaskStore.setState({ owner: undefined, prefill: undefined, prefillToken: undefined, reading: false, request: undefined, token: 0 });
});

describe("draft task store", () => {
    it("lets a late close from an earlier form leave the newer form open", () => {
        const store = useDraftTaskStore.getState();

        store.ask({ draft: "A", projectId: undefined, userId: "me" });

        const first = useDraftTaskStore.getState().token;

        store.open(first, { instructions: "A" });
        // Form A is cancelled while its save is pending, and form B opens before A's close arrives.
        useDraftTaskStore.getState().close(first);
        useDraftTaskStore.getState().ask({ draft: "B", projectId: undefined, userId: "me" });

        const second = useDraftTaskStore.getState().token;

        useDraftTaskStore.getState().open(second, { instructions: "B" });
        useDraftTaskStore.getState().close(first);

        expect(useDraftTaskStore.getState().prefill?.instructions).toBe("B");
        useDraftTaskStore.getState().close(second);
        expect(useDraftTaskStore.getState().prefill).toBeUndefined();
    });

    it("ignores a result for a request that was reset", () => {
        useDraftTaskStore.getState().ask({ draft: "A", projectId: undefined, userId: "me" });

        const stale = useDraftTaskStore.getState().token;

        useDraftTaskStore.getState().reset();
        useDraftTaskStore.getState().open(stale, { instructions: "A" });

        expect(useDraftTaskStore.getState().prefill).toBeUndefined();
    });
});

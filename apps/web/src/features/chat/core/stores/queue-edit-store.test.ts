import { beforeEach, describe, expect, it } from "vitest";

import { useQueueEditStore } from "./queue-edit-store";

beforeEach(() => {
    useQueueEditStore.getState().clear();
});

describe("a queued message's open edit", () => {
    it("opens with the message's own model and search mode", () => {
        useQueueEditStore.getState().start("t", "a", "go", { model: "other/model", searchMode: "web" });

        expect(useQueueEditStore.getState().editing.t).toStrictEqual({ draft: "go", id: "a", model: "other/model", searchMode: "web" });
    });

    it("keeps the picks while the text is typed, and the text while the picks change", () => {
        const store = useQueueEditStore.getState();

        store.start("t", "a", "go", { model: "other/model" });
        store.setDraft("t", "a", "go further");
        store.setOverrides("t", "a", { searchMode: "academic" });

        expect(useQueueEditStore.getState().editing.t).toStrictEqual({ draft: "go further", id: "a", searchMode: "academic" });
    });

    it("drops the picks with the edit, so a cancelled pick is not kept", () => {
        const store = useQueueEditStore.getState();

        store.start("t", "a", "go", { model: "other/model" });
        store.stop("t", "a");

        expect(useQueueEditStore.getState().editing.t).toBeUndefined();
    });

    it("ignores picks for a message whose editor is not the open one", () => {
        const store = useQueueEditStore.getState();

        store.start("t", "a", "go");
        store.setOverrides("t", "b", { model: "other/model" });

        expect(useQueueEditStore.getState().editing.t).toStrictEqual({ draft: "go", id: "a" });
    });
});

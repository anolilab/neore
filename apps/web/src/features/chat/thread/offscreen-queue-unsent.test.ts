import { afterEach, describe, expect, it } from "vitest";

import { useModelStore } from "@/features/chat/core/stores/model-store";
import { pruneParkedModelStates, saveParkedModelState } from "@/features/chat/split/composer-drafts";

import { holdsUnsentSettings } from "./offscreen-queue-unsent";

describe("a chat's unsent model pick and settings", () => {
    afterEach(() => {
        useModelStore.setState({ pendingSettings: undefined, selectedModelThreadId: undefined, userChangedModel: false });
        pruneParkedModelStates([]);
    });

    it("holds nothing for a chat the person left alone", () => {
        expect(holdsUnsentSettings("thread-1")).toBe(false);
    });

    it("holds a pick or settings the model store still describes this chat with", () => {
        useModelStore.setState({ selectedModelThreadId: "thread-1", userChangedModel: true });

        expect(holdsUnsentSettings("thread-1")).toBe(true);
        expect(holdsUnsentSettings("thread-2")).toBe(false);
    });

    it("holds what a split view parked under the chat when another pane took focus", () => {
        saveParkedModelState("thread-1", { userChangedMode: false, userChangedModel: true });
        saveParkedModelState("thread-2", { userChangedMode: true, userChangedModel: false });
        saveParkedModelState("thread-3", { pendingSettings: { customSystemPrompt: "be brief" }, userChangedMode: false, userChangedModel: false });
        saveParkedModelState("thread-4", { userChangedMode: false, userChangedModel: false });

        expect(holdsUnsentSettings("thread-1")).toBe(true);
        expect(holdsUnsentSettings("thread-2")).toBe(true);
        expect(holdsUnsentSettings("thread-3")).toBe(true);
        expect(holdsUnsentSettings("thread-4")).toBe(false);
    });
});

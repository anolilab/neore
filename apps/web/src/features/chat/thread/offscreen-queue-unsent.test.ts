import { afterEach, describe, expect, it } from "vitest";

import { useModelStore } from "@/features/chat/core/stores/model-store";
import { pruneParkedModelStates, saveParkedModelState, subscribeParkedModelStates, takeParkedModelState } from "@/features/chat/split/composer-drafts";

import { readUnsentSettings } from "./offscreen-queue-unsent";

describe("a chat's unsent model pick and settings", () => {
    afterEach(() => {
        useModelStore.setState({ pendingSettings: undefined, selectedModel: "", selectedModelThreadId: undefined, userChangedModel: false });
        pruneParkedModelStates([]);
    });

    it("has nothing for a chat the person left alone", () => {
        expect(readUnsentSettings("thread-1")).toStrictEqual({ hasPendingSettings: false, pickedModel: undefined });
    });

    it("reads the pick and the settings the model store still describes this chat with", () => {
        useModelStore.setState({
            pendingSettings: { customSystemPrompt: "be brief" },
            selectedModel: "other/model",
            selectedModelThreadId: "thread-1",
            userChangedModel: true,
        });

        expect(readUnsentSettings("thread-1")).toStrictEqual({ hasPendingSettings: true, pickedModel: "other/model" });
        expect(readUnsentSettings("thread-2")).toStrictEqual({ hasPendingSettings: false, pickedModel: undefined });
    });

    it("reads a model the store holds without a pick as no pick: a chat's own model is not the person's choice", () => {
        useModelStore.setState({ selectedModel: "the/chats-own", selectedModelThreadId: "thread-1", userChangedModel: false });

        expect(readUnsentSettings("thread-1").pickedModel).toBeUndefined();
    });

    it("reads what a split view parked under the chat when another pane took focus", () => {
        saveParkedModelState("thread-1", { model: "parked/model", userChangedMode: false, userChangedModel: true });
        saveParkedModelState("thread-2", { pendingSettings: { customSystemPrompt: "be brief" }, userChangedMode: false, userChangedModel: false });
        saveParkedModelState("thread-3", { model: "chats/own", userChangedMode: true, userChangedModel: false });

        expect(readUnsentSettings("thread-1")).toStrictEqual({ hasPendingSettings: false, pickedModel: "parked/model" });
        expect(readUnsentSettings("thread-2")).toStrictEqual({ hasPendingSettings: true, pickedModel: undefined });
        expect(readUnsentSettings("thread-3")).toStrictEqual({ hasPendingSettings: false, pickedModel: undefined });
    });

    it("does not tell them of a take or a prune that changes nothing", () => {
        let told = 0;
        const unsubscribe = subscribeParkedModelStates(() => {
            told += 1;
        });

        takeParkedModelState("thread-never-parked");
        pruneParkedModelStates([]);
        unsubscribe();

        expect(told).toBe(0);
    });

    it("tells whoever waits on a held message when a chat's parked state is saved, taken or pruned", () => {
        let told = 0;
        const unsubscribe = subscribeParkedModelStates(() => {
            told += 1;
        });

        saveParkedModelState("thread-1", { userChangedMode: false, userChangedModel: true });
        pruneParkedModelStates([]);
        unsubscribe();
        saveParkedModelState("thread-1", { userChangedMode: false, userChangedModel: true });

        expect(told).toBe(2);
    });
});

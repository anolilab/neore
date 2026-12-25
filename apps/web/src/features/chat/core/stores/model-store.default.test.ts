import { beforeEach, describe, expect, it } from "vitest";

import { useModelStore } from "./model-store";

const { getState } = useModelStore;

beforeEach(() => {
    getState().resetForNewThread(undefined, "before");
});

describe("setActualDefaultModel", () => {
    it("moves a new chat nobody picked a model in, and every new chat after it", () => {
        getState().setActualDefaultModel("saved");
        expect(getState().selectedModel).toBe("saved");

        getState().setSelectedModel("picked", "thread-1");
        getState().resetForNewThread(undefined);
        expect(getState().selectedModel).toBe("saved");
    });

    it("leaves a model picked in the new chat, and an open chat's own model, alone", () => {
        getState().setSelectedModel("picked", undefined);
        getState().setActualDefaultModel("saved");
        expect(getState().selectedModel).toBe("picked");

        getState().loadThreadData({ model: "thread-model" }, "thread-1");
        getState().setActualDefaultModel("other");
        expect(getState().selectedModel).toBe("thread-model");
    });
});

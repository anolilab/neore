import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { useModelStore } from "../stores/model-store";
import useCurrentModel from "./use-current-model";

const initial = useModelStore.getState();

afterEach(() => {
    useModelStore.setState({ selectedModel: initial.selectedModel });
});

describe("useCurrentModel", () => {
    it("shows the model that runs a retired id a thread or setting still holds, not the dead one", () => {
        useModelStore.setState({ selectedModel: "cf-kimi-k2.5" });

        expect(renderHook(() => useCurrentModel()).result.current).toBe("cf-qwen3.8-27b");
    });

    it("leaves a live model alone", () => {
        useModelStore.setState({ selectedModel: "cf-gpt-oss-120b" });

        expect(renderHook(() => useCurrentModel()).result.current).toBe("cf-gpt-oss-120b");
    });
});

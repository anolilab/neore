import type { GatewayModel } from "@neore/ai/models";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import useModelInfo from "./use-model-info";

const state = vi.hoisted(() => {
    return { threadModel: "cf-kimi-k2.5" as string | undefined };
});

vi.mock("@/hooks/use-feature-flagged-models", () => {
    return {
        default: () =>
            [{ context_window: 262_144, id: "cf-qwen3.8-27b", modelApiId: "@cf/qwen/qwen3.8-27b", provider: "cloudflare" }] as unknown as GatewayModel[],
    };
});
vi.mock("./use-validated-thread", () => {
    return {
        useValidatedThread: () => {
            return { threadData: { model: state.threadModel } };
        },
    };
});
vi.mock("./use-current-model", () => {
    return { default: () => "cf-qwen3.8-27b" };
});

describe("useModelInfo", () => {
    it("finds the catalog row of the model that runs a thread's retired model id, so the context meter shows", () => {
        const { result } = renderHook(() => useModelInfo("thread-1"));

        expect(result.current.modelId).toBe("cf-qwen3.8-27b");
        expect(result.current.contextWindow).toBe(262_144);
    });
});

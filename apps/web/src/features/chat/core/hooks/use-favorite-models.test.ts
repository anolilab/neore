import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import useFavoriteModels from "./use-favorite-models";

const state = vi.hoisted(() => {
    return { saved: [] as string[], written: [] as unknown[] };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUpdateUserSettings: () => {
            return {
                mutate: vi.fn(),
                updateLatest: async (change: (current: { favoriteModels: string[] }) => unknown) => {
                    state.written.push(change({ favoriteModels: state.saved }));
                },
            };
        },
        useUserSettings: () => {
            return { data: { favoriteModels: state.saved } };
        },
    };
});

describe("useFavoriteModels", () => {
    it("shows a star saved under a removed model's id as the model that runs it, each model once and in order", () => {
        state.saved = ["cf-gpt-oss-120b", "cf-kimi-k2.5", "cf-qwen3-30b-a3b", "cf-gemma-3-12b"];

        const { result } = renderHook(() => useFavoriteModels());

        expect(result.current.favoriteModelIds).toStrictEqual(["cf-gpt-oss-120b", "cf-qwen3.8-27b", "cf-gemma-4-26b"]);
        expect(result.current.isFavorite("cf-qwen3.8-27b")).toBe(true);
    });

    it("removes every saved spelling of a model when it is unstarred, and does not star it twice", async () => {
        state.saved = ["cf-kimi-k2.5", "cf-gpt-oss-120b", "cf-nemotron-3-120b"];
        state.written = [];

        const { result } = renderHook(() => useFavoriteModels());

        result.current.toggleFavorite("cf-qwen3.8-27b", false);
        result.current.toggleFavorite("cf-qwen3.8-27b", true);

        expect(state.written).toStrictEqual([{ favoriteModels: ["cf-gpt-oss-120b"] }, { favoriteModels: ["cf-qwen3.8-27b", "cf-gpt-oss-120b"] }]);
    });
});

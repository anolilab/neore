// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useModelStore } from "../stores/model-store";
import useSavedDefaultModel from "./use-saved-default-model";

const saved = vi.hoisted(() => {
    return { model: undefined as string | undefined };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useQuery: () => {
            return { data: { defaultModels: { textToText: saved.model } } };
        },
    };
});
vi.mock("@/features/settings/hooks/use-custom-models", () => {
    return { default: () => [] };
});
vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [{ id: "openai/gpt-5.1" }], useFeatureFlaggedModelsSettled: () => true };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { auth: { functions: { getAIUserPreferences: { queryOptions: String } } } };
        },
    };
});

beforeEach(() => {
    useModelStore.getState().setActualDefaultModel("before");
});

describe("useSavedDefaultModel", () => {
    it("starts new chats on the successor of a retired default, at medium effort when it always reasoned", () => {
        saved.model = "openai/o3";
        renderHook(() => {
            useSavedDefaultModel();
        });

        expect(useModelStore.getState()).toMatchObject({ actualDefaultEffort: 50, actualDefaultModel: "openai/gpt-5.1" });
    });

    it("sets no effort for a default that is still served", () => {
        saved.model = "openai/gpt-5.1";
        renderHook(() => {
            useSavedDefaultModel();
        });

        expect(useModelStore.getState()).toMatchObject({ actualDefaultEffort: undefined, actualDefaultModel: "openai/gpt-5.1" });
    });
});

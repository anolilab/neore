// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import useQueuedModelChoice from "./use-queued-model-choice";

const state = vi.hoisted(() => {
    return { thread: undefined as Record<string, unknown> | null | undefined };
});

vi.mock("@neore/ai/models", () => {
    return { isCustomModelId: () => false };
});
vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: false };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { model: "chat/model", thread: state.thread };
        },
    };
});
vi.mock("./composer-model-selector", () => {
    return {
        useBotThread: () => {
            return { isBotThread: false };
        },
    };
});

describe("whether a queued message may carry its own model", () => {
    beforeEach(() => {
        state.thread = { _id: "t", model: "chat/model" };
    });

    it("accepts a plain hosted text thread", () => {
        expect(renderHook(() => useQueuedModelChoice()).result.current).toBe(true);
    });

    it("refuses once Auto routing is on, so a model saved earlier cannot bypass it", () => {
        state.thread = { _id: "t", autoModel: true, model: "chat/model" };

        expect(renderHook(() => useQueuedModelChoice()).result.current).toBe(false);
    });

    it("refuses in image mode, so a text model saved earlier cannot bypass the media rules", () => {
        state.thread = { _id: "t", mode: "image", model: "chat/model" };

        expect(renderHook(() => useQueuedModelChoice()).result.current).toBe(false);
    });
});

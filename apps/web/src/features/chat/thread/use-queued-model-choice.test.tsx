// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import useQueuedModelChoice, { useQueuedModelChoiceState } from "./use-queued-model-choice";

const state = vi.hoisted(() => {
    return {
        anonymous: false,
        composerMode: "text" as string,
        model: "chat/model",
        providers: undefined as { enabled: boolean; id: string; type: string }[] | undefined,
        thread: undefined as Record<string, unknown> | null | undefined,
    };
});

vi.mock("@neore/ai/models", () => {
    return {
        isCustomModelId: (id: string | null | undefined) => typeof id === "string" && id.startsWith("custom:"),
        parseCustomModelId: (id: string | null | undefined) => {
            const [, providerId, modelId] = String(id).split(":", 3);

            return providerId && modelId ? { modelId, providerId } : undefined;
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useQuery: () => {
            return { data: state.providers };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    custom_providers: {
                        listCustomProviders: {
                            queryOptions: (arguments_: unknown) => arguments_,
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@/features/settings/lib/custom-models", () => {
    return {
        findLocalModelTarget: (providers: { enabled: boolean; id: string; type: string }[] | undefined, id: string) => {
            const provider = providers?.find((entry) => id.split(":", 2)[1] === entry.id);

            return provider?.enabled && provider.type === "local-browser" ? { providerId: provider.id } : undefined;
        },
    };
});
vi.mock("@/features/chat/core/stores/model-store", () => {
    return {
        useModelStore: (select: (value: { getComposerMode: () => string }) => unknown) => select({ getComposerMode: () => state.composerMode }),
    };
});
vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: state.anonymous };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { model: state.model, thread: state.thread, threadId: "t" };
        },
    };
});

const eligible = (): boolean => renderHook(() => useQueuedModelChoice()).result.current;

describe("whether a queued message may carry its own model", () => {
    beforeEach(() => {
        Object.assign(state, { anonymous: false, composerMode: "text", model: "chat/model", providers: undefined, thread: { _id: "t", model: "chat/model" } });
    });

    it("accepts a plain hosted text thread", () => {
        expect(eligible()).toBe(true);
    });

    it.each([
        [
            "a bot's chat, by its bot id alone: a collaborator's own bot list lacks the owner's bot",
            { thread: { botId: "someone-elses-bot", model: "chat/model" } },
        ],
        ["a guest's chat", { anonymous: true }],
        ["a switched thread", { thread: { activeAgent: { kind: "model", model: "x" }, model: "chat/model" } }],
        ["an Auto thread, so a model saved earlier cannot bypass it", { thread: { autoModel: true, model: "chat/model" } }],
        ["a thread on a paired computer", { thread: { model: "chat/model", runner: "host" } }],
        ["a group chat", { thread: { groupChat: { mode: "round-robin" }, model: "chat/model" } }],
        ["a multi-model chat", { thread: { model: "chat/model", multiChat: true } }],
        ["an image thread, so a text model saved earlier cannot bypass the media rules", { thread: { mode: "image", model: "chat/model" } }],
        ["a thread that has not loaded", { thread: undefined }],
    ])("refuses %s", (_name, patch) => {
        Object.assign(state, patch);

        expect(eligible()).toBe(false);
    });

    it("refuses once the composer is in Audio or a media mode, though the thread's saved mode is still text", () => {
        for (const composerMode of ["audio", "image", "video"]) {
            state.composerMode = composerMode;

            expect(eligible()).toBe(false);
        }
    });

    it("accepts a hosted custom endpoint, as it runs through the gateway", () => {
        Object.assign(state, { model: "custom:hosted:m", providers: [{ enabled: true, id: "hosted", type: "openai-compatible" }] });

        expect(eligible()).toBe(true);
    });

    it("refuses a browser-local custom model, and one whose endpoint is not known yet or is gone", () => {
        state.model = "custom:local:m";
        state.providers = [{ enabled: true, id: "local", type: "local-browser" }];

        expect(eligible()).toBe(false);

        state.providers = undefined;

        expect(eligible()).toBe(false);
        // Not answered yet is not the same as no: a saved pick is held, not dropped.
        expect(renderHook(() => useQueuedModelChoiceState()).result.current).toBe("pending");

        state.providers = [{ enabled: true, id: "other", type: "openai-compatible" }];

        expect(eligible()).toBe(false);
        expect(renderHook(() => useQueuedModelChoiceState()).result.current).toBe("no");
    });
});

// @vitest-environment jsdom

import { ANONYMOUS_FREE_MODEL } from "@neore/ai/constants";
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useModelStore } from "@/features/chat/core/stores/model-store";

import NoteTargetSource from "./note-target-source";

const state = vi.hoisted(() => {
    return {
        group: null as null | object,
        isAnonymous: false,
        local: undefined as undefined | object,
        model: "",
        terms: undefined as undefined | { terms: string[] },
        thread: undefined as undefined | object,
    };
});

vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: state.isAnonymous };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { model: state.model, thread: state.thread, threadId: "t-1" };
        },
    };
});
vi.mock("@/hooks/use-feature-flagged-models", () => {
    return {
        default: () => [
            { id: "gemini", name: "Gemini", supportsAudioInput: true },
            { id: "claude", name: "Claude" },
            { id: ANONYMOUS_FREE_MODEL, name: "Free" },
        ],
    };
});
vi.mock("@/features/chat/group/use-group-chat", () => {
    return { useGroupChat: () => state.group };
});
vi.mock("@/features/local-models/hooks/use-local-model-turn", () => {
    return { useLocalModelTarget: () => state.local };
});
vi.mock("@/lib/lunora/crpc", () => {
    const queryOptions = vi.fn();

    return {
        useCRPC: () => {
            return { chat: { sensitive_terms_store: { getSensitiveTerms: { queryOptions } } } };
        },
    };
});
vi.mock("@tanstack/react-query", async (importOriginal) => {
    return {
        ...(await importOriginal<object>()),
        useQuery: () => {
            return { data: state.terms };
        },
    };
});

const reach = (isFanOut = false): unknown => {
    const onChange = vi.fn();

    render(<NoteTargetSource isFanOut={isFanOut} onChange={onChange} />).unmount();

    return onChange.mock.lastCall?.[0];
};

beforeEach(() => {
    Object.assign(state, {
        group: null,
        isAnonymous: false,
        local: undefined,
        model: "gemini",
        terms: { terms: [] },
        thread: {},
    });
    useModelStore.getState().setComposerMode("text", "t-1");
    useModelStore.setState({ pendingSettings: undefined });
});

describe(NoteTargetSource, () => {
    it("promises that the recording is heard only where one known model hears it", () => {
        expect(reach()).toStrictEqual({ modelName: "Gemini", reach: "heard" });

        state.model = "claude";

        expect(reach()).toStrictEqual({ modelName: "Claude", reach: "transcript" });
    });

    it("goes by the model the chat runs on now, not the one it was started with", () => {
        state.model = "claude";
        state.thread = { activeAgent: { model: "claude" }, model: "gemini" };

        expect(reach()).toStrictEqual({ modelName: "Claude", reach: "transcript" });
    });

    it("names the free model for a guest, whatever is picked", () => {
        state.isAnonymous = true;

        expect(reach()).toStrictEqual({ modelName: "Free", reach: "transcript" });
    });

    it("says a stateless chat sends the transcript only, also once it is switched on for the next message", () => {
        state.thread = { statelessMode: true };

        expect(reach()).toMatchObject({ reach: "stateless" });

        state.thread = {};
        useModelStore.setState({ pendingSettings: { statelessMode: true } });

        expect(reach()).toMatchObject({ reach: "stateless" });
    });

    it("says the transcript goes alone for a person with sensitive terms, whatever the model", () => {
        state.terms = { terms: ["Project Falcon"] };

        expect(reach()).toMatchObject({ reach: "terms" });
    });

    it("promises nothing while the terms load, or where more than one model may answer", () => {
        expect(reach(true)).toMatchObject({ reach: "varies" });

        for (const change of [{ terms: undefined }, { group: {} }, { thread: { autoModel: true } }, { thread: { botId: "b1" } }]) {
            const before = { ...state };

            Object.assign(state, change);

            expect(reach()).toMatchObject({ reach: "varies" });

            Object.assign(state, before);
        }
    });

    it("refuses a note for a local model and for an image request", () => {
        state.local = {};

        expect(reach()).toMatchObject({ reach: "refused" });

        state.local = undefined;
        useModelStore.getState().setComposerMode("image", "t-1");

        expect(reach()).toMatchObject({ reach: "refused" });
    });
});

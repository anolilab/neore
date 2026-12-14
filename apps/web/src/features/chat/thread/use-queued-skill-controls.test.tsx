// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import useQueuedSkillControls, { skillSlugOf } from "./use-queued-skill-controls";

const state = vi.hoisted(() => {
    return {
        getSettings: undefined as unknown as ReturnType<typeof vi.fn>,
        thread: { _id: "t-1" } as Record<string, unknown>,
    };
});

vi.mock("@neore/backend/api", () => {
    return { api: { skills: { functions: { getQueuedSkillSettings: "getQueuedSkillSettings" } } } };
});
vi.mock("@/lib/lunora/crpc", () => {
    return { useAction: () => state.getSettings };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { session: { activeOrganizationId: "org-1" }, user: { id: "me" } } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { thread: state.thread, threadId: "t-1" };
        },
    };
});

const wrapper = ({ children }: { children: ReactNode }) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};

/** The slug has to stay put this long before it is looked up. */
const settle = async () => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
    });
    // The answer the lookup then gets lands a few turns later.
    await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
    });
};

beforeEach(() => {
    vi.useFakeTimers();
    state.thread = { _id: "t-1" };
    state.getSettings = vi.fn(async () => {
        return {};
    });
});

afterEach(() => {
    vi.useRealTimers();
});

describe("which of a queued message's picks its skill replaces", () => {
    it("finds the slug a draft starts with, and none in plain text", () => {
        expect(skillSlugOf("/review the diff")).toBe("review");
        expect(skillSlugOf("  /a-b")).toBe("a-b");
        expect(skillSlugOf("see /usr/bin")).toBeUndefined();
        expect(skillSlugOf("/Bad_Slug x")).toBeUndefined();
    });

    it("reads nothing for a draft that invokes no skill in an ordinary chat", async () => {
        const { result } = renderHook(() => useQueuedSkillControls("plain text"), { wrapper });

        await settle();

        expect(result.current.state).toBe("none");
        expect(state.getSettings).not.toHaveBeenCalled();
    });

    it("takes what the server resolved for the slug in this chat: the caller's own skill over a newer shared one", async () => {
        // The server resolves the caller's own skill first (`findSkillBySlug`); the editor shows what it returns.
        state.getSettings = vi.fn(async () => {
            return { modelId: "own/model" };
        });

        const { result } = renderHook(() => useQueuedSkillControls("/review x"), { wrapper });

        await settle();

        expect(state.getSettings).toHaveBeenCalledWith({ slug: "review", threadId: "t-1" });
        expect(result.current).toMatchObject({ modelId: "own/model", searchMode: false, state: "ready" });
    });

    it("reads a temporary chat's test-drive skill for a draft that names no skill, and holds the picks back until it answers", async () => {
        state.thread = { _id: "t-1", isTemporary: true };
        state.getSettings = vi.fn(async () => {
            return { searchMode: "web" };
        });

        const { result } = renderHook(() => useQueuedSkillControls("no slash here"), { wrapper });

        expect(result.current.state).toBe("loading");

        await settle();

        expect(state.getSettings).toHaveBeenCalledWith({ slug: undefined, threadId: "t-1" });
        expect(result.current).toMatchObject({ modelId: undefined, searchMode: true, state: "ready" });
    });

    it("leaves both picks to a slash word the server found no skill for", async () => {
        const { result } = renderHook(() => useQueuedSkillControls("/nothing here"), { wrapper });

        await settle();

        expect(result.current).toMatchObject({ modelId: undefined, searchMode: false, state: "ready" });
    });

    it("looks a slug up once after it has stopped changing, not once per letter", async () => {
        const { rerender, result } = renderHook(({ draft }) => useQueuedSkillControls(draft), { initialProps: { draft: "/r" }, wrapper });

        rerender({ draft: "/re" });
        rerender({ draft: "/rev" });
        rerender({ draft: "/review" });

        expect(result.current.state).toBe("loading");
        expect(state.getSettings).not.toHaveBeenCalled();

        await settle();

        expect(state.getSettings).toHaveBeenCalledTimes(1);
        expect(state.getSettings).toHaveBeenCalledWith({ slug: "review", threadId: "t-1" });
    });

    it("says the settings could not be read after a failure, and a retry reads them again", async () => {
        state.getSettings = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ searchMode: "web" });

        const { result } = renderHook(() => useQueuedSkillControls("/review x"), { wrapper });

        await settle();

        expect(result.current.state).toBe("failed");
        // Unknown settings keep both picks held back.
        expect(result.current.searchMode).toBe(true);

        act(() => {
            result.current.retry();
        });

        await settle();

        expect(result.current.state).toBe("ready");
        expect(state.getSettings).toHaveBeenCalledTimes(2);
    });
});

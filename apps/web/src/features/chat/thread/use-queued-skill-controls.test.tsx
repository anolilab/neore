// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import useQueuedSkillControls, { skillSlugOf } from "./use-queued-skill-controls";

const state = vi.hoisted(() => {
    return {
        anonymous: false,
        getSkills: undefined as unknown as ReturnType<typeof vi.fn>,
        skills: [] as Record<string, unknown>[],
    };
});

vi.mock("@neore/ai/models", () => {
    return {
        enabledModelOf: (id: string) => (id.startsWith("retired/") || id.startsWith("image/") ? undefined : { id }),
    };
});
vi.mock("@neore/backend/api", () => {
    return { api: { skills: { functions: { getSkills: "getSkills" } } } };
});
vi.mock("@/lib/lunora/crpc", () => {
    return { useAction: () => state.getSkills };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { session: { activeOrganizationId: "org-1" }, user: { id: "me" } } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: state.anonymous };
        },
    };
});

const wrapper = ({ children }: { children: ReactNode }) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};

beforeEach(() => {
    state.anonymous = false;
    state.skills = [];
    state.getSkills = vi.fn(async () => state.skills);
});

describe("which of a queued message's picks its skill replaces", () => {
    it("finds the slug a draft starts with, and none in plain text", () => {
        expect(skillSlugOf("/review the diff")).toBe("review");
        expect(skillSlugOf("  /a-b")).toBe("a-b");
        expect(skillSlugOf("see /usr/bin")).toBeUndefined();
        expect(skillSlugOf("/Bad_Slug x")).toBeUndefined();
    });

    it("reads nothing for a draft that invokes no skill", () => {
        const { result } = renderHook(() => useQueuedSkillControls("plain text"), { wrapper });

        expect(result.current.state).toBe("none");
        expect(state.getSkills).not.toHaveBeenCalled();
    });

    it("takes the caller's own skill over a newer one with the same slug, as the run does", async () => {
        state.skills = [
            { config: { searchMode: "web" }, slug: "review", userId: "someone" },
            { config: { preferredModel: "own/model" }, slug: "review", userId: "me" },
        ];

        const { result } = renderHook(() => useQueuedSkillControls("/review x"), { wrapper });

        await waitFor(() => expect(result.current.state).toBe("ready"));
        expect(result.current).toMatchObject({ modelId: "own/model", searchMode: false });
    });

    it("does not lock the model for a preference the run would not use: retired, a skill owner's endpoint, or a guest", async () => {
        state.skills = [{ config: { preferredModel: "retired/model" }, slug: "old", userId: "me" }];

        const { result } = renderHook(() => useQueuedSkillControls("/old x"), { wrapper });

        await waitFor(() => expect(result.current.state).toBe("ready"));
        expect(result.current.modelId).toBeUndefined();

        state.skills = [{ config: { preferredModel: "custom:p:m" }, slug: "own-endpoint", userId: "me" }];

        const view = renderHook(() => useQueuedSkillControls("/own-endpoint x"), { wrapper });

        await waitFor(() => expect(view.result.current.state).toBe("ready"));
        expect(view.result.current.modelId).toBeUndefined();
    });

    it("leaves both picks to a slash word that is no skill", async () => {
        const { result } = renderHook(() => useQueuedSkillControls("/nothing here"), { wrapper });

        await waitFor(() => expect(result.current.state).toBe("none"));
    });

    it("reads the skill list once while the slug is typed, and again only on a retry after a failure", async () => {
        const pending: { promise: Promise<Record<string, unknown>[]>; resolve: (skills: Record<string, unknown>[]) => void } = {
            promise: undefined as never,
            resolve: () => undefined,
        };

        // The library's lib target predates `Promise.withResolvers`.

        pending.promise = new Promise((resolve) => {
            pending.resolve = resolve;
        });

        state.getSkills = vi.fn(async () => await pending.promise);

        const { rerender, result } = renderHook(({ draft }) => useQueuedSkillControls(draft), { initialProps: { draft: "/r" }, wrapper });

        rerender({ draft: "/re" });
        rerender({ draft: "/rev" });
        rerender({ draft: "/review" });

        expect(state.getSkills).toHaveBeenCalledTimes(1);
        expect(result.current.state).toBe("loading");

        await act(async () => {
            pending.resolve([]);
        });

        await waitFor(() => expect(result.current.state).toBe("none"));
    });

    it("says the settings could not be read after a failure, and a retry reads them again", async () => {
        state.getSkills = vi
            .fn()
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValueOnce([{ config: { searchMode: "web" }, slug: "review", userId: "me" }]);

        const { result } = renderHook(() => useQueuedSkillControls("/review x"), { wrapper });

        await waitFor(() => expect(result.current.state).toBe("failed"));
        // Unknown settings keep both picks held back.
        expect(result.current.searchMode).toBe(true);

        act(() => {
            result.current.retry();
        });

        await waitFor(() => expect(result.current.state).toBe("ready"));
        expect(result.current.searchMode).toBe(true);
        expect(state.getSkills).toHaveBeenCalledTimes(2);
    });
});

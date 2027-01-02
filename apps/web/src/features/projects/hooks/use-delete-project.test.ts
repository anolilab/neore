import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readHeldDraft, writeHeldDraft } from "@/features/workflow/utils/held-draft-store";

const { options } = vi.hoisted(() => {
    return { options: { current: undefined as { onSuccess?: (data: unknown, variables: { projectId: string }) => void } | undefined } };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "u1" } } };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useMutation: (given: typeof options.current) => {
            options.current = given;

            return { mutateAsync: vi.fn() };
        },
        useQuery: vi.fn(),
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                projects: {
                    functions: {
                        deleteProject: {
                            mutationOptions: (given: object) => given,
                        },
                    },
                },
            };
        },
        useLunoraAuth: () => {
            return { isAuthenticated: true, isLoading: false };
        },
    };
});

const { useDeleteProject } = await import("./use-projects");

afterEach(() => {
    globalThis.localStorage.clear();
});

describe("deleting a workflow", () => {
    it("removes what this device kept of its steps waiting for a choice, and nothing of another workflow", () => {
        const held = [{ id: "a", kind: "edited" as const, mine: null, theirs: null }];

        writeHeldDraft("u1", "p1", held);
        writeHeldDraft("u1", "p2", held);
        renderHook(() => useDeleteProject());
        options.current?.onSuccess?.(undefined, { projectId: "p1" });

        expect(readHeldDraft("u1", "p1")).toEqual([]);
        expect(readHeldDraft("u1", "p2")).toEqual(held);
    });
});

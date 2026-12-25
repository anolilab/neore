import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useModelStore } from "../stores/model-store";
import { useLinkProject } from "./use-link-project";

const { fetchQuery, showWarning } = vi.hoisted(() => {
    return { fetchQuery: vi.fn(), showWarning: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useQueryClient: () => {
            return { fetchQuery };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { projects: { functions: { findRepoProject: { queryOptions: (args: unknown) => args } } } };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showWarning };
});

const pendingProject = () => useModelStore.getState().pendingSettings?.projectId;

beforeEach(() => {
    fetchQuery.mockReset().mockResolvedValue({ projectId: "p1", title: "App" });
    showWarning.mockClear();
    useModelStore.getState().setPendingSettings(undefined);
});

describe(useLinkProject, () => {
    it("files the new chat in the project that lists the repository", async () => {
        await renderHook(() => useLinkProject()).result.current("gitlab.com/group/app");

        expect(fetchQuery).toHaveBeenCalledExactlyOnceWith({ forNewChat: true, url: "gitlab.com/group/app" });
        expect(pendingProject()).toBe("p1");
        expect(showWarning).not.toHaveBeenCalled();
    });

    it("keeps a project the person picked meanwhile", async () => {
        const file = renderHook(() => useLinkProject()).result.current("octo/hello");

        useModelStore.getState().setPendingSettings({ projectId: "mine" });
        await file;

        expect(pendingProject()).toBe("mine");
    });

    it("does nothing once the person has gone on to another page", async () => {
        const { result, unmount } = renderHook(() => useLinkProject());
        const file = result.current("octo/hello");

        unmount();
        await file;

        expect(pendingProject()).toBeUndefined();
        expect(showWarning).not.toHaveBeenCalled();
    });

    it.each([
        ["no project lists it", async () => null, "None of your projects lists octo/hello. The chat starts outside a project."],
        [
            "the lookup fails",
            async () => {
                throw new Error("no");
            },
            "Could not look for a project with octo/hello. The chat starts outside a project.",
        ],
    ])("says so when %s", async (_name, answer, notice) => {
        fetchQuery.mockImplementation(answer);
        await renderHook(() => useLinkProject()).result.current("octo/hello");

        expect(showWarning).toHaveBeenCalledExactlyOnceWith(notice);
        expect(pendingProject()).toBeUndefined();
    });
});

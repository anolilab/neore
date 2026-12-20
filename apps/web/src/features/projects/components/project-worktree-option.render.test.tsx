/**
 * The project's "a worktree for each thread" switch: hidden while the flag is off, read only then, saved as it changes, and honest about a
 * save that was refused. The backend calls are mocked; what the switch asks of them is what is asserted.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ProjectWorktreeOption from "./project-worktree-option";

const DESCRIPTION = /Each new coding-agent thread in this project works in its own copy of the folder/u;

const harness = vi.hoisted(() => {
    return {
        flag: false,
        queried: [] as unknown[],
        saved: [] as unknown[],
        saveError: undefined as unknown,
        stored: false,
        toasts: [] as string[],
    };
});

// Unit tests do not compile the Lingui macros: a template is its text.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagEnabled: () => harness.flag };
});

vi.mock("sonner", () => {
    return {
        toast: {
            error: (message: string) => {
                harness.toasts.push(message);
            },
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const get = {
        queryKey: (args: unknown) => ["getProjectWorktreeOption", args],
        queryOptions: (args: unknown) => {
            return {
                queryFn: async () => {
                    harness.queried.push(args);

                    return harness.stored;
                },
                queryKey: ["getProjectWorktreeOption", args],
                ...(typeof args === "symbol" && { enabled: false }),
            };
        },
    };
    const set = {
        mutationOptions: () => {
            return {
                mutationFn: async (args: unknown) => {
                    if (harness.saveError !== undefined) {
                        throw harness.saveError;
                    }

                    harness.saved.push(args);
                    harness.stored = (args as { enabled: boolean }).enabled;

                    return null;
                },
            };
        },
    };

    return {
        useCRPC: () => {
            return { acp: { worktree_option: { getProjectWorktreeOption: get, setProjectWorktreeOption: set } } };
        },
    };
});

beforeEach(() => {
    harness.flag = false;
    harness.queried = [];
    harness.saved = [];
    harness.saveError = undefined;
    harness.stored = false;
    harness.toasts = [];
});

const mount = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })}>
            <ProjectWorktreeOption projectId="p1" />
        </QueryClientProvider>,
    );

describe("the project's worktree switch", () => {
    it("shows nothing and reads nothing while the flag is off", () => {
        const { container } = mount();

        expect(container.textContent).toBe("");
        expect(harness.queried).toEqual([]);
    });

    it("shows the saved choice, named for the switch and described", async () => {
        harness.flag = true;
        harness.stored = true;
        mount();

        const toggle = await screen.findByRole("switch", { name: "A worktree for each thread" });

        await vi.waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
        expect(screen.getByText(DESCRIPTION)).toBeTruthy();
        expect(harness.queried).toEqual([{ projectId: "p1" }]);
    });

    it("saves the new choice as it changes, once", async () => {
        harness.flag = true;
        mount();

        const toggle = await screen.findByRole("switch", { name: "A worktree for each thread" });

        await vi.waitFor(() => expect(Object.hasOwn(toggle.dataset, "disabled")).toBe(false));
        await userEvent.setup().click(toggle);

        await vi.waitFor(() => expect(harness.saved).toEqual([{ enabled: true, projectId: "p1" }]));
        await vi.waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    });

    it("says so when the save was refused for the cap, and when it failed otherwise", async () => {
        harness.flag = true;
        mount();

        const toggle = await screen.findByRole("switch", { name: "A worktree for each thread" });

        await vi.waitFor(() => expect(Object.hasOwn(toggle.dataset, "disabled")).toBe(false));
        harness.saveError = Object.assign(new Error("x"), { data: { code: "WORKTREE_OPTION_FULL" } });
        await userEvent.setup().click(toggle);
        await vi.waitFor(() => expect(harness.toasts).toEqual(["Too many projects have this turned on. Turn it off in one first."]));
        // The switch shows what is stored, not what was asked.
        await vi.waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));

        harness.saveError = new Error("boom");
        await userEvent.setup().click(toggle);
        await vi.waitFor(() => expect(harness.toasts.at(-1)).toBe("The change was not saved. Try again."));
    });
});

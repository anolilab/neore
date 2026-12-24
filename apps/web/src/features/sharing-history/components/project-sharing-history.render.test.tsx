/** `<ProjectSharingHistory>`: shown to the project's owner alone, and nothing of the history is read before it is asked for. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ProjectSharingHistory from "./project-sharing-history";

const state = vi.hoisted(() => {
    const project: { current: { userId?: string } } = { current: {} };

    return { history: vi.fn(), project, projectReads: vi.fn() };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { message: String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { message: string }) => descriptor.message, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthActiveOrganization: () => {
            return { data: null };
        },
        useAuthSession: () => {
            return { data: { user: { id: "user-alice" } } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                projects: {
                    functions: {
                        getProject: {
                            queryOptions: (args: { projectId: string }) => {
                                return {
                                    queryFn: async () => {
                                        state.projectReads(args);

                                        return state.project.current;
                                    },
                                    queryKey: ["project", args.projectId],
                                };
                            },
                        },
                    },
                },
            };
        },
        useLunora: () => {
            return { query: state.history };
        },
    };
});

const show = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <ProjectSharingHistory projectId="project-1" />
        </QueryClientProvider>,
    );

describe("a project's sharing history", () => {
    beforeEach(() => {
        state.history.mockReset();
        state.projectReads.mockReset();
    });

    it.each([
        ["another person's project", { userId: "user-bob" }],
        ["a project that names no owner", {}],
    ])("is not offered on %s", async (_name, project) => {
        state.project.current = project;
        const { container } = show();

        await waitFor(() => expect(state.projectReads).toHaveBeenCalled());

        expect(container.textContent).toBe("");
        expect(state.history).not.toHaveBeenCalled();
    });

    it("reads this project's history once its owner asks for it", async () => {
        state.project.current = { userId: "user-alice" };
        state.history.mockResolvedValue({ continueCursor: null, page: [] });
        show();

        const button = await screen.findByRole("button", { name: "Show history" });

        expect(state.history).not.toHaveBeenCalled();
        fireEvent.click(button);

        expect(await screen.findByText("No sharing events.")).toBeTruthy();
        expect(state.history).toHaveBeenCalledWith(expect.anything(), { cursor: null, projectId: "project-1", view: "project" });
    });
});

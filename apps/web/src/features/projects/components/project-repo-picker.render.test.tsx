import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ProjectRepoPicker from "./project-repo-picker";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

// `gate.open` holds every repository-list answer back until it resolves.
const { gate, lookup, reads, repositories } = vi.hoisted(() => {
    return {
        gate: { open: Promise.resolve() },
        // `lookup.fails` makes the reopened run's project lookup (`findRepoProject`) fail.
        lookup: { fails: false },
        // How many times the repository list was read.
        reads: { count: 0 },
        repositories: [
            { id: "repo_a", isDefault: false, url: "https://github.com/acme/web.git" },
            { defaultBranch: "develop", id: "repo_b", isDefault: true, url: "https://github.com/acme/api.git" },
        ],
    };
});

vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken: skip } = await import("@tanstack/react-query");

    return {
        useCRPC: () => {
            return {
                projects: {
                    functions: {
                        findRepoProject: {
                            queryOptions: (args: unknown) =>
                                args === skip
                                    ? { queryFn: skip, queryKey: ["find"] }
                                    : {
                                          queryFn: async () => {
                                              if (lookup.fails) {
                                                  throw new Error("lookup failed");
                                              }

                                              return { projectId: "p_far", title: "Far" };
                                          },
                                          queryKey: ["find", args],
                                      },
                        },
                        listProjectRepos: {
                            queryOptions: (args: unknown) =>
                                args === skip
                                    ? { queryFn: skip, queryKey: ["repos"] }
                                    : {
                                          queryFn: async () => {
                                              reads.count += 1;
                                              await gate.open;

                                              return repositories;
                                          },
                                          queryKey: ["repos", args],
                                      },
                        },
                    },
                },
            };
        },
    };
});

beforeEach(() => {
    gate.open = Promise.resolve();
    lookup.fails = false;
    // The popup positions itself with these; jsdom lacks getAnimations, and the setup's observer mock (re-installed before every test) is not constructible.
    Element.prototype.getAnimations = () => [];
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
});

describe("ProjectRepoPicker", () => {
    it("preselects the picked project's default repository with its default branch", async () => {
        const user = userEvent.setup();

        const onPick = vi.fn();

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ProjectRepoPicker branch="" onPick={onPick} projects={[{ _id: "p_web", title: "Web" }]} repoUrl="" />
            </QueryClientProvider>,
        );

        fireEvent.click(screen.getByRole("combobox", { name: "Project" }));
        const focusTarget = await screen.findByRole("option", { name: "Web" });

        act(() => {
            focusTarget.focus();
        });
        await user.keyboard("{Enter}");

        await waitFor(() => expect(onPick).toHaveBeenCalledWith(repositories[1]));
    });

    it("never preselects into a form that no longer shows the picker", async () => {
        const user = userEvent.setup();

        let release: () => void = () => undefined;

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        gate.open = new Promise<void>((resolve) => {
            release = resolve;
        });

        const onPick = vi.fn();
        const { unmount } = render(
            <QueryClientProvider client={new QueryClient()}>
                <ProjectRepoPicker branch="" onPick={onPick} projects={[{ _id: "p_web", title: "Web" }]} repoUrl="" />
            </QueryClientProvider>,
        );

        fireEvent.click(screen.getByRole("combobox", { name: "Project" }));
        const focusTarget = await screen.findByRole("option", { name: "Web" });

        act(() => {
            focusTarget.focus();
        });
        await user.keyboard("{Enter}");
        // The run's assignee changes before the project's repositories arrive: the picker is gone.
        unmount();
        release();
        await gate.open;
        await new Promise((resolve) => {
            setTimeout(resolve, 0);
        });

        expect(onPick).not.toHaveBeenCalled();
    });

    it("reopened on a saved run, shows the project that lists its repository, typed in short form", async () => {
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ProjectRepoPicker branch="" onPick={vi.fn()} projects={[{ _id: "p_web", title: "Web" }]} repoUrl="acme/api" />
            </QueryClientProvider>,
        );

        const project = await screen.findByRole("combobox", { name: "Project" });

        expect(project.textContent).toContain("No project");
        await waitFor(() => expect(screen.getByRole("combobox", { name: "Project" }).textContent).toContain("Far"));
        await waitFor(() => expect(screen.getByRole("combobox", { name: "Project repository" }).textContent).toContain("acme/api"));
    });

    it("drops the project found for a reopened run once its repository is edited before a project is picked", async () => {
        const client = new QueryClient();
        const picker = (repoUrl: string) => (
            <QueryClientProvider client={client}>
                <ProjectRepoPicker branch="" onPick={vi.fn()} projects={[{ _id: "p_web", title: "Web" }]} repoUrl={repoUrl} />
            </QueryClientProvider>
        );
        const { rerender } = render(picker("acme/api"));

        await waitFor(() => expect(screen.getByRole("combobox", { name: "Project" }).textContent).toContain("Far"));

        rerender(picker("acme/other"));

        await waitFor(() => expect(screen.getByRole("combobox", { name: "Project" }).textContent).toContain("No project"));
    });

    it("keeps the project found for a reopened run when another of its repositories is picked", async () => {
        const user = userEvent.setup();

        const client = new QueryClient();
        // The task form writes the picked repository into the run, as `task-form-dialog.tsx` does.
        const Form = () => {
            const [repoUrl, setRepoUrl] = useState("acme/api");

            return (
                <QueryClientProvider client={client}>
                    <ProjectRepoPicker
                        branch=""
                        onPick={(repo: { url: string }) => setRepoUrl(repo.url)}
                        projects={[{ _id: "p_web", title: "Web" }]}
                        repoUrl={repoUrl}
                    />
                </QueryClientProvider>
            );
        };

        render(<Form />);
        await waitFor(() => expect(screen.getByRole("combobox", { name: "Project" }).textContent).toContain("Far"));

        fireEvent.click(await screen.findByRole("combobox", { name: "Project repository" }));
        const focusTarget = await screen.findByRole("option", { name: "acme/web" });

        act(() => {
            focusTarget.focus();
        });
        await user.keyboard("{Enter}");

        await waitFor(() => expect(screen.getByRole("combobox", { name: "Project repository" }).textContent).toContain("acme/web"));
        expect(screen.getByRole("combobox", { name: "Project" }).textContent).toContain("Far");
    });

    it("says so when the reopened run's project cannot be looked up, rather than showing no project as the answer", async () => {
        lookup.fails = true;

        render(
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                <ProjectRepoPicker branch="" onPick={vi.fn()} projects={[{ _id: "p_web", title: "Web" }]} repoUrl="acme/api" />
            </QueryClientProvider>,
        );

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("Could not look up this repository's project.");
        expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
    });

    it("reads the open project's repositories again while the picker stays open", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });

        try {
            reads.count = 0;
            render(
                <QueryClientProvider client={new QueryClient()}>
                    <ProjectRepoPicker branch="" onPick={vi.fn()} projects={[{ _id: "p_web", title: "Web" }]} repoUrl="acme/api" />
                </QueryClientProvider>,
            );
            await waitFor(() => expect(reads.count).toBe(1));

            await act(async () => {
                await vi.advanceTimersByTimeAsync(15_000);
            });

            expect(reads.count).toBe(2);
        } finally {
            vi.useRealTimers();
        }
    });
});

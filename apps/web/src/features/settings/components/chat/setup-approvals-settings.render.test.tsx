/**
 * The account's saved approvals to run a repository's `.neore/setup`, listed with a control to withdraw each one.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import SetupApprovalsSettings from "./setup-approvals-settings";

const state = vi.hoisted(() => {
    return {
        approvals: undefined as undefined | { approvedAt: number; repoUrl: string; setupSha: string }[],
        invalidate: vi.fn(),
        mutate: vi.fn((_variables: unknown, _options?: unknown) => undefined),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Trans: ({ children }: { children?: unknown }) => children,
        useLingui: () => {
            return { t: text };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                coding_agents: {
                    functions: {
                        listSetupApprovals: {
                            queryKey: () => ["approvals"],
                            queryOptions: () => {
                                return { queryKey: ["approvals"] };
                            },
                        },
                        revokeRepoSetup: {
                            mutationOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { isPending: false, mutate: state.mutate };
        },
        useQuery: () => {
            return { data: state.approvals, isLoading: state.approvals === undefined };
        },
        useQueryClient: () => {
            return { invalidateQueries: state.invalidate };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: vi.fn() } };
});

const RUNS_LATER = /runs that start later/u;
const SHA = "a".repeat(40);

describe("SetupApprovalsSettings", () => {
    beforeEach(() => {
        state.mutate.mockClear();
        state.approvals = [];
    });

    it("says so when nothing is approved", () => {
        render(<SetupApprovalsSettings />);

        expect(screen.getByText("No repository setups are approved.")).toBeTruthy();
    });

    it("lists each approved repository and commit, newest first", () => {
        state.approvals = [
            { approvedAt: 1, repoUrl: "https://github.com/acme/old.git", setupSha: "b".repeat(40) },
            { approvedAt: 2, repoUrl: "https://github.com/acme/app.git", setupSha: SHA },
        ];
        render(<SetupApprovalsSettings />);

        const rows = screen.getAllByRole("listitem");

        expect(rows).toHaveLength(2);
        expect(rows[0]?.textContent).toContain("acme/app");
        expect(rows[0]?.textContent).toContain(SHA.slice(0, 12));
        expect(rows[1]?.textContent).toContain("acme/old");
    });

    it("withdraws one approval for its repository and commit, and says it applies to runs that start later", () => {
        state.approvals = [{ approvedAt: 2, repoUrl: "https://github.com/acme/app.git", setupSha: SHA }];
        render(<SetupApprovalsSettings />);

        fireEvent.click(screen.getByRole("button", { name: "Revoke approval for acme/app at aaaaaaaaaaaa" }));

        expect(state.mutate).toHaveBeenCalledWith({ repoUrl: "https://github.com/acme/app.git", setupSha: SHA });
        expect(screen.getByText(RUNS_LATER)).toBeTruthy();
    });
});

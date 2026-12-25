/** A finished run links the pull request it opened, on whichever host that is. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { CodingAgentRun } from "./coding-agent-run-view";
import CodingAgentRunView from "./coding-agent-run-view";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        Plural: () => null,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const options = {
        mutationOptions: () => {
            return {};
        },
        queryOptions: () => {
            return {};
        },
    };

    return {
        useCRPC: () => {
            return { coding_agents: { functions: { approveRepoSetup: options, cancelRun: options, getRun: options } } };
        },
        useLunoraActionOptions: () => {
            return {};
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useMutation: () => {
            return { isPending: false, mutate: vi.fn() };
        },
        useQueries: () => [],
        useQuery: () => {
            return { data: undefined };
        },
    };
});

const RUN = {
    agent: "claude_code",
    baseBranch: "main",
    canOpenPr: false,
    diff: null,
    error: null,
    log: "",
    prPending: false,
    prompt: "Fix it",
    repoUrl: "https://gitlab.com/group/project.git",
    setupApprovalNeeded: null,
    setupFix: null,
    setupFixRunId: null,
    setupFixRunIds: [],
    status: "succeeded",
    summary: null,
} as unknown as CodingAgentRun;

const VIEW_LINK = /View pull request/u;

describe(CodingAgentRunView, () => {
    it.each(["https://gitlab.com/group/project/-/merge_requests/3", "https://dev.azure.com/acme/shop/_git/web/pullrequest/3"])("links %s", (prUrl) => {
        render(<CodingAgentRunView run={{ ...RUN, prUrl }} />);

        expect(screen.getByRole("link", { name: VIEW_LINK }).getAttribute("href")).toBe(prUrl);
    });

    it("never links an address that is not https", () => {
        render(<CodingAgentRunView run={{ ...RUN, prUrl: "data:text/html,x" }} />);

        expect(screen.queryByRole("link")).toBeNull();
    });
});

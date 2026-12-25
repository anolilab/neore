/**
 * The merge panel with its real write hooks: a refused auto-merge reads the pull request header again, and the confirmation that
 * follows names the base the host has now, not the one the refused write was held to.
 */

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import MergePanel from "./merge-panel";

const { host, setAutoMerge } = vi.hoisted(() => {
    return { host: { baseSha: "base1" }, setAutoMerge: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

vi.mock("@neore/ui/components/confirm-dialog", () => {
    return {
        default: ({ confirmLabel, onConfirm, open }: { confirmLabel?: string; onConfirm: () => void; open: boolean }) =>
            open ? <button onClick={onConfirm} type="button">{`confirm:${String(confirmLabel)}`}</button> : null,
    };
});

vi.mock("@neore/backend/api", () => {
    return {
        api: {
            source_control: {
                merge_functions: {
                    getMergeStatus: "getMergeStatus",
                    mergePullRequest: "mergePullRequest",
                    rerunCheck: "rerunCheck",
                    setAutoMerge: "setAutoMerge",
                },
                stack_merge_functions: { getStackMergeResult: "getStackMergeResult", mergeStack: "mergeStack" },
            },
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        createLunoraActionQueryOptions: () => {
            return {
                queryFn: async () => {
                    return { autoMergeAllowed: true, autoMergeEnabled: false, methods: ["squash"], state: "clean", status: "ok" };
                },
            };
        },
        useAction: (name: string) => (name === "setAutoMerge" ? setAutoMerge : vi.fn()),
        useLunora: () => {
            return {};
        },
    };
});

vi.mock("../lib/use-develop", () => {
    return { DEVELOP_QUERY_ROOT: "develop", READ: { retry: false }, useDevelopUser: () => "user" };
});

vi.mock("../lib/use-review-messages", () => {
    return {
        useReviewMessages: () => {
            return { edit: String, write: String };
        },
    };
});

const address = { number: 7, repository: "octo/hello" };
const NATIVE = { degradation: "none", supported: true };
const capabilities = { groups: { merge: { auto: NATIVE, now: NATIVE } } } as never;
const head = "a".repeat(40);

/** The page as PullRequestView feeds it: the header is a query, and a refresh under way holds the panel back. */
const Page = () => {
    const header = useQuery({
        queryFn: async () => {
            return { baseSha: host.baseSha };
        },
        queryKey: ["develop", "user", "pull", address],
        staleTime: Infinity,
    });

    if (header.data === undefined) {
        return null;
    }

    return (
        <MergePanel
            address={address}
            baseBranch="main"
            baseSha={header.data.baseSha}
            capabilities={capabilities}
            headBranch="fix/thing"
            headSha={head}
            hostLabel="GitHub"
            requestNoun="pull request"
            stale={header.isFetching}
        />
    );
};

const confirmAuto = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Merge when ready" }));
    fireEvent.click(screen.getByRole("button", { name: "confirm:Merge when ready" }));
};

describe("MergePanel after a refused auto-merge", () => {
    beforeEach(() => {
        host.baseSha = "base1";
        setAutoMerge.mockReset();
    });

    it("reads the header again, and the next confirmation sends the base the host has now", async () => {
        const client = new QueryClient();

        render(
            <QueryClientProvider client={client}>
                <Page />
            </QueryClientProvider>,
        );

        // The pull request is retargeted with the same head: the host refuses the write held to the old base.
        setAutoMerge.mockResolvedValueOnce({ reason: "The pull request changed.", status: "rejected" }).mockResolvedValueOnce({ status: "ok" });
        host.baseSha = "base2";
        await confirmAuto();

        await vi.waitFor(() => expect(setAutoMerge).toHaveBeenCalledTimes(1));
        expect(setAutoMerge.mock.calls[0]?.[0]).toMatchObject({ expected: { baseSha: "base1" } });

        // The header is read again (not only the merge status), and the panel names the new base once it has it.
        await vi.waitFor(() => expect(client.getQueryData<{ baseSha: string }>(["develop", "user", "pull", address])?.baseSha).toBe("base2"));
        await vi.waitFor(() => expect((screen.getByRole("button", { name: "Merge when ready" }) as HTMLButtonElement).disabled).toBe(false));

        await confirmAuto();

        await vi.waitFor(() => expect(setAutoMerge).toHaveBeenCalledTimes(2));
        expect(setAutoMerge.mock.calls[1]?.[0]).toMatchObject({ expected: { baseSha: "base2" } });
    });
});

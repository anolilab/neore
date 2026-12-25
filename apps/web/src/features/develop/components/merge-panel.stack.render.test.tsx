/**
 * The merge panel on a pull request of a stack: it lists every pull request that lands, the confirmation sends exactly that list, no
 * auto-merge is offered, and a merge the host runs in the background is never shown as merged before the host says so.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import MergePanel from "./merge-panel";

const { mergeStack, readResult } = vi.hoisted(() => {
    return { mergeStack: vi.fn(), readResult: vi.fn() };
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
        default: ({ confirmLabel, description, onConfirm, open }: { confirmLabel?: string; description?: string; onConfirm: () => void; open: boolean }) =>
            open ? (
                <div>
                    <p>{description}</p>
                    <button onClick={onConfirm} type="button">{`confirm:${String(confirmLabel)}`}</button>
                </div>
            ) : null,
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

const MERGED = /^Merged on GitHub/u;
const sha = (char: string): string => char.repeat(40);
const host = { listing: "read" as "read" | "unreadable" };
const head = sha("3");
const stack = {
    baseBranch: "main",
    baseSha: sha("0"),
    members: [
        { draft: false, headSha: sha("1"), number: 1, state: "merged", title: "Bottom, merged" },
        { draft: false, headSha: sha("2"), number: 2, state: "open", title: "Middle" },
        { draft: false, headSha: head, number: 3, state: "open", title: "Top" },
        { draft: true, headSha: sha("4"), number: 4, state: "open", title: "Above, a draft" },
    ],
    number: 9,
};

vi.mock("@/lib/lunora/crpc", () => {
    return {
        createLunoraActionQueryOptions: () => {
            return {
                queryFn: async () => {
                    return {
                        autoMergeAllowed: true,
                        autoMergeEnabled: false,
                        methods: ["squash"],
                        stack: host.listing === "read" ? stack : host.listing,
                        state: "clean",
                        status: "ok",
                    };
                },
            };
        },
        useAction: (name: string) => {
            if (name === "mergeStack") {
                return mergeStack;
            }

            return name === "getStackMergeResult" ? readResult : vi.fn();
        },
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
            return { edit: String, write: (result: { status: string }) => result.status };
        },
    };
});

const NATIVE = { degradation: "none", supported: true };
const capabilities = { groups: { merge: { auto: NATIVE, now: NATIVE, stack: NATIVE } } } as never;

const renderPanel = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <MergePanel
                address={{ number: 3, repository: "octo/hello" }}
                baseBranch="two"
                baseSha={sha("e")}
                capabilities={capabilities}
                headBranch="fix/thing"
                headSha={head}
                hostLabel="GitHub"
                requestNoun="pull request"
            />
        </QueryClientProvider>,
    );

const confirm = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Merge all 2" }));
    fireEvent.click(screen.getByRole("button", { name: "confirm:Merge all 2" }));
};

describe("MergePanel on a stacked pull request", () => {
    beforeEach(() => {
        host.listing = "read";
        mergeStack.mockReset();
        readResult.mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("lists the open pull requests that land, from the bottom up, and offers no auto-merge nor a merge of this one alone", async () => {
        renderPanel();

        const list = await screen.findByRole("list");

        expect(
            within(list)
                .getAllByRole("listitem")
                .map((item) => item.textContent),
        ).toEqual([`#2 Middle ${sha("2").slice(0, 7)}`, `#3 Top ${head.slice(0, 7)} (this one)`]);
        expect(screen.queryByRole("button", { name: "Merge when ready" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Squash and merge" })).toBeNull();
    });

    it("offers no merge at all, and says why, when the stack cannot be read", async () => {
        host.listing = "unreadable";
        renderPanel();

        expect(await screen.findByText("This pull request is in a stack, which cannot be merged from here. Merge it on GitHub.")).toBeTruthy();
        expect(screen.queryByRole("list")).toBeNull();
        expect(screen.queryByRole("button", { name: "Squash and merge" })).toBeNull();
    });

    it("sends exactly the list and base it showed, and says a pending merge is not merged yet", async () => {
        mergeStack.mockResolvedValue({ status: "pending", uuid: "abc-1" });
        renderPanel();
        await confirm();

        await vi.waitFor(() => expect(mergeStack).toHaveBeenCalledTimes(1));
        expect(mergeStack.mock.calls[0]?.[0]).toEqual({
            expected: {
                baseBranch: "main",
                baseSha: sha("0"),
                pullRequests: [
                    { headSha: sha("2"), number: 2 },
                    { headSha: head, number: 3 },
                ],
                stackNumber: 9,
            },
            method: "squash",
            number: 3,
            repository: "octo/hello",
        });
        expect(await screen.findByText("GitHub is merging these in the background. They are not merged yet.")).toBeTruthy();
        expect(screen.queryByText(MERGED)).toBeNull();
        expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
    });

    it("reads where it stands when the person asks, and says merged only once the host does", async () => {
        mergeStack.mockResolvedValue({ status: "pending", uuid: "abc-1" });
        readResult.mockResolvedValue({ status: "merged" });
        renderPanel();
        await confirm();

        fireEvent.click(await screen.findByRole("button", { name: "Check again" }));

        expect(await screen.findByText(`Merged on GitHub: #2 (${sha("2").slice(0, 7)}), #3 (${head.slice(0, 7)}).`)).toBeTruthy();
        expect(readResult).toHaveBeenCalledWith({
            number: 3,
            pullRequests: mergeStack.mock.calls[0]?.[0].expected.pullRequests,
            repository: "octo/hello",
            uuid: "abc-1",
        });
    });

    it.each([
        ["queued", { status: "enqueued" }, "GitHub added these to its merge queue. They are not merged yet: the queue merges them once its checks pass."],
        [
            "refused for a changed stack",
            { change: "head_moved", status: "stack_changed" },
            "A pull request in the stack has new commits since you opened this page, so nothing was merged. Look at the list again.",
        ],
        ["failed", { reason: "Required checks have not passed", status: "failed" }, "GitHub could not merge these: Required checks have not passed"],
        ["unconfirmed", { status: "unconfirmed" }, "Could not confirm whether these were merged. Check on GitHub before you try again."],
    ])("says so plainly when the merge is %s", async (_name, outcome, text) => {
        mergeStack.mockResolvedValue(outcome);
        renderPanel();
        await confirm();

        expect(await screen.findByText(text)).toBeTruthy();
        expect(screen.queryByText(MERGED)).toBeNull();
    });
});

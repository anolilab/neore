// @vitest-environment jsdom

/**
 * The series over the real commit hook: the plan is read, and each commit is sent only once the computer said the one before it was made,
 * each exactly once and naming the plan's token. The dialog's own test stands in for the commit hook; this one does not.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import useCommitSeries from "./use-commit-series";
import useHostCommit from "./use-host-commit";

const backend = vi.hoisted(() => {
    return {
        /** What the computer says became of each commit, by its call id; absent while it runs. */
        ends: new Map<string, Record<string, unknown>>(),
        sent: [] as { message: string; paths: string[]; planToken?: string }[],
    };
});

const TOKEN = "0123456789abcdef".repeat(2);

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

vi.mock("@/lib/native/bridge", () => {
    return { notifyNative: async () => {} };
});

vi.mock("@neore/backend/api", () => {
    return { api: { acp: { commit: { openCommitPullRequest: "openCommitPullRequest" } } } };
});

vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");
    const query = (key: string, read: (callId: string) => unknown) => {
        return {
            // `skipToken` is a symbol; anything else names the call.
            queryOptions: (args: symbol | { callId: string }) =>
                typeof args === "symbol" ? { queryFn: skipToken, queryKey: [key] } : { queryFn: async () => read(args.callId), queryKey: [key, args.callId] },
        };
    };

    return {
        useAction: () => async () => {},
        useCRPC: () => {
            return {
                acp: {
                    commit: {
                        cancelHostCommit: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async () => {
                                        return { sent: true };
                                    },
                                };
                            },
                        },
                        commitAndPush: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async (args: (typeof backend.sent)[number]) => {
                                        backend.sent.push(args);

                                        return { callId: `c${backend.sent.length}`, sent: true };
                                    },
                                };
                            },
                        },
                        getCommitPlan: query("plan", () => {
                            return { state: "done", states: ["M", "A", "M"], token: TOKEN };
                        }),
                        getHostCommit: query("commit", (callId) => backend.ends.get(callId) ?? { state: "running" }),
                        planCommit: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async () => {
                                        return { callId: "p1", sent: true };
                                    },
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const made = (digit: string) => {
    return { branch: "feature", repository: "https://github.com/a/b.git", sha: digit.repeat(40), state: "done" };
};

const setup = async () => {
    const client = new QueryClient();
    const view = renderHook(
        () => {
            const commit = useHostCommit("thread-1");

            return useCommitSeries("thread-1", commit);
        },
        { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> },
    );

    act(() => view.result.current.read(["a", "b", "c"], ""));
    await waitFor(() => expect(view.result.current.proposal?.kind).toBe("ready"));
    act(() =>
        view.result.current.edit([
            { files: ["a"], id: 1, message: "one" },
            { files: ["b"], id: 2, message: "two" },
            { files: ["c"], id: 3, message: "three" },
        ]),
    );
    act(() => view.result.current.start());

    /** The computer answers a call, and the status is asked again at once. */
    const end = async (callId: string, status: Record<string, unknown>) => {
        await waitFor(() => expect(backend.sent.length).toBeGreaterThanOrEqual(Number(callId.slice(1))));
        backend.ends.set(callId, status);
        await act(async () => await client.invalidateQueries({ queryKey: ["commit", callId] }));
    };

    return { end, view };
};

beforeEach(() => {
    backend.ends.clear();
    backend.sent.length = 0;
});

describe(useCommitSeries, () => {
    it("sends each commit once, in order, only after the one before it was made", async () => {
        const { end, view } = await setup();

        await waitFor(() => expect(backend.sent).toHaveLength(1));
        expect(view.result.current.isRunning).toBe(true);

        await end("c1", made("1"));
        await waitFor(() => expect(backend.sent).toHaveLength(2));
        await end("c2", made("2"));
        await waitFor(() => expect(backend.sent).toHaveLength(3));
        await end("c3", made("3"));

        await waitFor(() => expect(view.result.current.isRunning).toBe(false));
        expect(backend.sent.map(({ message, paths, planToken }) => [message, paths, planToken])).toStrictEqual([
            ["one", ["a"], TOKEN],
            ["two", ["b"], TOKEN],
            ["three", ["c"], TOKEN],
        ]);
        expect(view.result.current.run?.made.map((one) => one.callId)).toStrictEqual(["c1", "c2", "c3"]);
    });

    it("sends nothing after a commit that failed", async () => {
        const { end, view } = await setup();

        await end("c1", made("1"));
        await end("c2", { reason: "Git did not finish in time.", state: "failed" });

        await waitFor(() => expect(view.result.current.isRunning).toBe(false));
        expect(backend.sent).toHaveLength(2);
        expect(view.result.current.run?.made).toHaveLength(1);
    });
});

// @vitest-environment jsdom

/**
 * The series over the real commit hook: the plan is read, and each commit is sent only once the computer said the one before it was made,
 * each exactly once and naming the plan's token. The dialog's own test stands in for the commit hook; this one does not.
 */
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import useCommitSeries from "./use-commit-series";
import useHostCommit from "./use-host-commit";

const backend = vi.hoisted(() => {
    return {
        cancels: [] as { callId: string }[],
        /** What the computer says became of each commit, by its call id; absent while it runs. */
        ends: new Map<string, Record<string, unknown>>(),
        notices: [] as unknown[],
        /** Held until the test lets the send answer, when set. */
        sending: undefined as Promise<void> | undefined,
        sent: [] as { message: string; paths: string[]; planToken?: string }[],
        /** Call ids whose status cannot be read now. */
        unread: new Set<string>(),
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
    return {
        notifyNative: async (notice: unknown) => {
            backend.notices.push(notice);
        },
    };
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
                                    mutationFn: async (args: { callId: string }) => {
                                        backend.cancels.push(args);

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

                                        const callId = `c${backend.sent.length}`;

                                        await backend.sending;

                                        return { callId, sent: true };
                                    },
                                };
                            },
                        },
                        getCommitPlan: query("plan", () => {
                            return { state: "done", states: ["M", "A", "M"], token: TOKEN };
                        }),
                        getHostCommit: query("commit", (callId) => {
                            if (backend.unread.has(callId)) {
                                throw new Error("offline");
                            }

                            return backend.ends.get(callId) ?? { state: "running" };
                        }),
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
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

    const readAgain = async (callId: string) => await act(async () => await client.invalidateQueries({ queryKey: ["commit", callId] }));

    /** The computer answers a call, and the status is asked again at once. */
    const end = async (callId: string, status: Record<string, unknown>) => {
        await waitFor(() => expect(backend.sent.length).toBeGreaterThanOrEqual(Number(callId.slice(1))));
        backend.ends.set(callId, status);
        await readAgain(callId);
    };

    return { end, readAgain, view };
};

beforeEach(() => {
    backend.cancels.length = 0;
    backend.ends.clear();
    backend.notices.length = 0;
    backend.sending = undefined;
    backend.sent.length = 0;
    backend.unread.clear();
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
        // One notice for the three commits.
        expect(backend.notices).toStrictEqual([{ title: "Commit finished" }]);
    });

    it("sends nothing after a commit that failed", async () => {
        const { end, view } = await setup();

        await end("c1", made("1"));
        await end("c2", { outcome: "unknown", reason: "Git did not finish in time.", state: "failed" });

        await waitFor(() => expect(view.result.current.isRunning).toBe(false));
        expect(backend.sent).toHaveLength(2);
        expect(view.result.current.run?.made).toHaveLength(1);
    });

    it("starts nothing more once it could not say what became of a commit, though it hears later that it was made", async () => {
        backend.unread.add("c1");

        const { readAgain, view } = await setup();

        await waitFor(() => expect(view.result.current.state.kind).toBe("unknown"));
        expect(view.result.current.isRunning).toBe(false);

        backend.unread.delete("c1");
        backend.ends.set("c1", made("1"));
        await readAgain("c1");

        await waitFor(() => expect(view.result.current.run?.made).toHaveLength(1));
        expect(view.result.current.isRunning).toBe(false);
        expect(backend.sent).toHaveLength(1);
        expect(backend.notices).toStrictEqual([{ title: "Commit outcome not known" }]);
    });

    it("stops the commit whose send has not answered yet, once its call has an id, and starts no later one", async () => {
        let answerSend = (): void => undefined;

        backend.sending = new Promise<void>((resolve) => {
            answerSend = resolve;
        });

        const { end, view } = await setup();

        await waitFor(() => expect(view.result.current.state.kind).toBe("sending"));
        act(() => view.result.current.halt());
        expect(backend.cancels).toHaveLength(0);

        answerSend();
        await waitFor(() => expect(backend.cancels).toStrictEqual([{ callId: "c1", threadId: "thread-1" }]));

        await end("c1", made("1"));
        await waitFor(() => expect(view.result.current.isRunning).toBe(false));
        expect(backend.sent).toHaveLength(1);
        expect(backend.cancels).toHaveLength(1);
    });

    it("offers the pull request once the host is connected, from the last commit made, though a later one failed", async () => {
        const { end, view } = await setup();

        await end("c1", { ...made("1"), canOpenPullRequest: false, connectHost: "gitlab.com" });
        await end("c2", { outcome: "not_made", reason: "Git could not make the commit (a hook or signing may have refused it).", state: "failed" });
        await waitFor(() => expect(view.result.current.isRunning).toBe(false));
        expect(view.result.current.lastMade?.commit.canOpenPullRequest).toBe(false);

        // The person connects the host and comes back to the page.
        backend.ends.set("c1", { ...made("1"), canOpenPullRequest: true });
        act(() => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
        });

        await waitFor(() => expect(view.result.current.lastMade?.commit.canOpenPullRequest).toBe(true));
        expect(view.result.current.lastMade?.commit.connectHost).toBeUndefined();
        focusManager.setFocused(undefined);
    });

    it("starts nothing after a push that failed, and does not say the commit was not pushed", async () => {
        const { end, view } = await setup();

        await end("c1", {
            outcome: "push_unknown",
            reason: "The commit was made here, but the push was refused or failed, and nothing was forced.",
            state: "failed",
        });

        await waitFor(() => expect(view.result.current.isRunning).toBe(false));
        expect(backend.sent).toHaveLength(1);
        expect(backend.notices).toStrictEqual([{ title: "Commit outcome not known" }]);
    });

    it("treats an answer it cannot read as not known, and starts nothing after it", async () => {
        const { end, view } = await setup();

        await end("c1", { outcome: "unknown", reason: "The computer's answer was not one this app can read.", state: "failed" });

        await waitFor(() => expect(view.result.current.isRunning).toBe(false));
        expect(backend.sent).toHaveLength(1);
        expect(backend.notices).toStrictEqual([{ title: "Commit outcome not known" }]);
    });
});

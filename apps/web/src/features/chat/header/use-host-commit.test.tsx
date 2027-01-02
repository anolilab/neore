// @vitest-environment jsdom

/**
 * The commit hook: the mutation that queues the commit, then the status read (asked again only while it runs), a stop, and the action that
 * opens the pull request after it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import useHostCommit, { COMMIT_POLL_MS } from "./use-host-commit";

const backend = vi.hoisted(() => {
    return {
        cancelFails: false,
        cancelRefused: false,
        cancels: [] as unknown[],
        openPullRequest: undefined as ((args: unknown) => Promise<unknown>) | undefined,
        opened: [] as unknown[],
        reads: 0,
        send: undefined as ((args: unknown) => Promise<unknown>) | undefined,
        sent: [] as unknown[],
        statuses: [] as Record<string, unknown>[],
    };
});

const notified = vi.hoisted(() => [] as unknown[]);

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

vi.mock("@/lib/native/bridge", () => {
    return {
        notifyNative: async (notice: unknown) => {
            notified.push(notice);
        },
    };
});

vi.mock("@neore/backend/api", () => {
    return { api: { acp: { commit: { openCommitPullRequest: "openCommitPullRequest" } } } };
});

vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");

    return {
        useAction: () => async (args: unknown) => {
            backend.opened.push(args);

            return await backend.openPullRequest?.(args);
        },
        useCRPC: () => {
            return {
                acp: {
                    commit: {
                        cancelHostCommit: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async (args: unknown) => {
                                        backend.cancels.push(args);

                                        if (backend.cancelFails) {
                                            throw new Error("network");
                                        }

                                        return backend.cancelRefused ? { reason: "busy", sent: false } : { sent: true };
                                    },
                                };
                            },
                        },
                        commitAndPush: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async (args: unknown) => {
                                        backend.sent.push(args);

                                        return await backend.send?.(args);
                                    },
                                };
                            },
                        },
                        getHostCommit: {
                            queryOptions: (args: unknown) =>
                                args === skipToken
                                    ? { queryFn: skipToken, queryKey: ["getHostCommit"] }
                                    : {
                                          queryFn: async () => {
                                              backend.reads += 1;

                                              return backend.statuses[Math.min(backend.reads - 1, backend.statuses.length - 1)];
                                          },
                                          queryKey: ["getHostCommit", args],
                                      },
                        },
                    },
                },
            };
        },
    };
});

const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

const mount = () => renderHook(() => useHostCommit("thread-1"), { wrapper });

const DONE = { branch: "feature", canOpenPullRequest: true, repository: "https://github.com/a/b.git", sha: "a".repeat(40), state: "done" };
const INPUT = { message: "fix: a", paths: ["a.ts"] };

beforeEach(() => {
    notified.length = 0;
    backend.cancelFails = false;
    backend.cancelRefused = false;
    backend.cancels = [];
    backend.opened = [];
    backend.reads = 0;
    backend.sent = [];
    backend.statuses = [{ state: "running" }];
    backend.send = async () => await { callId: "c1", sent: true };
    backend.openPullRequest = async () => await { url: "https://github.com/a/b/pull/7" };
});

afterEach(() => {
    vi.useRealTimers();
});

describe("useHostCommit", () => {
    it("is idle until a commit is asked for, then sends the message and the paths for this thread", async () => {
        const { result } = mount();

        expect(result.current.state).toStrictEqual({ kind: "idle" });

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state).toStrictEqual({ callId: "c1", kind: "running" }));

        expect(backend.sent).toStrictEqual([{ ...INPUT, threadId: "thread-1" }]);
    });

    it("reads again while it runs and shows the branch and commit the computer signed once it is done", async () => {
        backend.statuses = [{ state: "running" }, DONE];

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("running"));
        await waitFor(() => expect(result.current.state.kind).toBe("done"), { timeout: COMMIT_POLL_MS * 3 });

        expect(result.current.state).toStrictEqual({
            commit: { branch: "feature", canOpenPullRequest: true, repository: "https://github.com/a/b.git", sha: "a".repeat(40) },
            kind: "done",
        });
    });

    it("tells the desktop shell once when a commit it watched run has ended", async () => {
        backend.statuses = [{ state: "running" }, DONE];

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("running"));
        await waitFor(() => expect(result.current.state.kind).toBe("done"), { timeout: COMMIT_POLL_MS * 3 });

        expect(notified).toStrictEqual([{ title: "Commit finished" }]);
    });

    it("does not tell an outcome it could not read as a failure to the desktop shell", async () => {
        backend.statuses = [{ state: "running" }, { state: "unknown" }];

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("running"));
        await waitFor(() => expect(result.current.state.kind).toBe("unknown"), { timeout: COMMIT_POLL_MS * 3 });

        expect(notified).toStrictEqual([{ title: "Commit outcome not known" }]);
    });

    it("shows the computer's phrase when the commit failed", async () => {
        backend.statuses = [{ outcome: "not_made", reason: "This is the default branch; start a branch for this work first.", state: "failed" }];

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("failed"));

        expect(result.current.state).toStrictEqual({
            kind: "failed",
            outcome: "not_made",
            reason: "This is the default branch; start a branch for this work first.",
        });
    });

    it.each([
        ["not_made", "Commit did not finish"],
        ["not_pushed", "Commit did not finish"],
        ["push_unknown", "Commit outcome not known"],
        ["unknown", "Commit outcome not known"],
    ] as const)("tells the desktop shell a commit that ended with the outcome %s as %j", async (outcome, title) => {
        backend.statuses = [{ state: "running" }, { outcome, reason: "Words.", state: "failed" }];

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("running"));
        await waitFor(() => expect(result.current.state.kind).toBe("failed"), { timeout: COMMIT_POLL_MS * 3 });

        expect(notified).toStrictEqual([{ title }]);
    });

    it.each([
        [
            { reason: "running", sent: false },
            { kind: "refused", reason: "running" },
        ],
        [
            { reason: "outdated", sent: false },
            { kind: "refused", reason: "outdated" },
        ],
        [{ sent: true }, { kind: "refused" }],
    ])("shows a refusal the backend gave: %j", async (answer, expected) => {
        backend.send = async () => await answer;

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("refused"));

        expect(result.current.state).toStrictEqual(expected);
        expect(backend.reads).toBe(0);
    });

    it.each([
        ["FORBIDDEN", "locked"],
        ["TOO_MANY_REQUESTS", "rate_limited"],
        ["BAD_REQUEST", "invalid"],
    ])("reads a %s answer as the refusal %s, and a dropped connection as unreachable", async (code, reason) => {
        backend.send = async () => {
            throw Object.assign(new Error("x"), { code });
        };

        const { result: refusedResult } = mount();

        act(() => {
            refusedResult.current.start(INPUT);
        });
        await waitFor(() => expect(refusedResult.current.state).toStrictEqual({ kind: "refused", reason }));

        backend.send = async () => {
            throw new Error("network");
        };

        const { result: droppedResult } = mount();

        act(() => {
            droppedResult.current.start(INPUT);
        });
        await waitFor(() => expect(droppedResult.current.state).toStrictEqual({ kind: "unreachable" }));
    });

    it("reads the out-of-project refusal as its own reason, not as an invalid message", async () => {
        backend.send = async () => {
            throw Object.assign(new Error("x"), { code: "BAD_REQUEST", data: { code: "HOST_START_OUT_OF_SCOPE" } });
        };

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state).toStrictEqual({ kind: "refused", reason: "out_of_scope" }));
    });

    it("asks the computer to stop the commit by its call id", async () => {
        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("running"));
        act(() => {
            result.current.cancel();
        });
        await waitFor(() => expect(backend.cancels).toStrictEqual([{ callId: "c1", threadId: "thread-1" }]));
    });

    it("says so when the request to stop did not reach the server, and clears it on the next try", async () => {
        backend.cancelFails = true;

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("running"));
        act(() => {
            result.current.cancel();
        });
        await waitFor(() => expect(result.current.stopFailed).toBe(true));

        backend.cancelFails = false;
        act(() => {
            result.current.cancel();
        });
        await waitFor(() => expect(result.current.stopFailed).toBe(false));
    });

    it("says so when the backend answers that no stop was queued", async () => {
        backend.cancelRefused = true;

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("running"));
        act(() => {
            result.current.cancel();
        });
        await waitFor(() => expect(result.current.stopFailed).toBe(true));
    });

    it("drops the answer of a pull request opened for a commit the person has since left", async () => {
        backend.statuses = [DONE];

        let answer: (value: unknown) => void = () => {};

        // The web build's lib has no `Promise.withResolvers`.
        const reply = new Promise<unknown>((resolve) => {
            answer = resolve;
        });

        backend.openPullRequest = async () => await reply;

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("done"));

        let pending: Promise<void> = Promise.resolve();

        act(() => {
            pending = result.current.open({ body: "", title: "t" });
        });
        act(() => {
            result.current.reset();
        });
        await act(async () => {
            answer({ url: "https://github.com/a/b/pull/7" });
            await pending;
        });

        expect(result.current.pullRequest).toStrictEqual({ kind: "idle" });
    });

    it("opens the pull request with the person's title and text once the commit is made, and gives its link", async () => {
        backend.statuses = [DONE];

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("done"));
        await act(async () => {
            await result.current.open({ body: "Why.", title: "Fix a thing" });
        });

        expect(backend.opened).toStrictEqual([{ body: "Why.", callId: "c1", threadId: "thread-1", title: "Fix a thing" }]);
        expect(result.current.pullRequest).toStrictEqual({ kind: "opened", url: "https://github.com/a/b/pull/7" });
    });

    it("tells why the pull request could not be opened, with the backend's words, or none when the call itself failed", async () => {
        backend.statuses = [DONE];
        backend.openPullRequest = async () => await { error: "from the backend", host: "GitHub", problem: "not_connected" };

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("done"));
        await act(async () => {
            await result.current.open({ body: "", title: "t" });
        });
        expect(result.current.pullRequest).toStrictEqual({
            kind: "error",
            message: "from the backend",
            signIn: { host: "GitHub", problem: "not_connected" },
        });

        backend.openPullRequest = async () => {
            throw new Error("network");
        };
        await act(async () => {
            await result.current.open({ body: "", title: "t" });
        });
        expect(result.current.pullRequest).toStrictEqual({ kind: "error", message: "" });
    });

    it("forgets the commit and the pull request on reset", async () => {
        backend.statuses = [DONE];

        const { result } = mount();

        act(() => {
            result.current.start(INPUT);
        });
        await waitFor(() => expect(result.current.state.kind).toBe("done"));
        act(() => {
            result.current.reset();
        });

        expect(result.current.state).toStrictEqual({ kind: "idle" });
        expect(result.current.pullRequest).toStrictEqual({ kind: "idle" });
    });
});

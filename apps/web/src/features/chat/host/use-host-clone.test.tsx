/**
 * The clone hook: the mutation that queues the clone, then the status read, asked again only while the clone is running.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { clearClones, CLONE_MEMORY_MS } from "./host-clone-memory";
import useHostClone, { CLONE_POLL_MS, CLONE_WAIT_MS } from "./use-host-clone";

const notify = vi.hoisted(() => vi.fn());

const backend = vi.hoisted(() => {
    return {
        hangs: false,
        readFails: false,
        reads: 0,
        sent: [] as unknown[],
        send: undefined as ((args: unknown) => Promise<unknown>) | undefined,
        statuses: [] as { reason?: string; state: string }[],
    };
});

vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");

    return {
        useCRPC: () => {
            return {
                acp: {
                    remote: {
                        cloneRepository: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async (args: unknown) => {
                                        backend.sent.push(args);

                                        return backend.send?.(args);
                                    },
                                };
                            },
                        },
                        getHostClone: {
                            queryOptions: (args: unknown) =>
                                args === skipToken
                                    ? { queryFn: skipToken, queryKey: ["getHostClone"] }
                                    : {
                                          queryFn: async () => {
                                              backend.reads += 1;

                                              if (backend.hangs) {
                                                  return new Promise<never>(() => {});
                                              }

                                              if (backend.readFails) {
                                                  throw new Error("network");
                                              }

                                              return backend.statuses[Math.min(backend.reads - 1, backend.statuses.length - 1)];
                                          },
                                          queryKey: ["getHostClone", args],
                                      },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/native/bridge", () => {
    return { notifyNative: notify };
});

const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

const mountClone = (threadId: string, sessionId: string) => renderHook(() => useHostClone(threadId, sessionId), { wrapper });

beforeEach(() => {
    sessionStorage.clear();
    notify.mockClear();
    backend.hangs = false;
    backend.readFails = false;
    backend.reads = 0;
    backend.sent = [];
    backend.statuses = [];
    backend.send = async () => {
        return { callId: "call-1", directory: "neore", sent: true };
    };
});

describe("use host clone", () => {
    it("sends the thread and the address, then reads the call's status", async () => {
        backend.statuses = [{ state: "done" }];

        const { result } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper });

        expect(result.current.state).toEqual({ kind: "idle" });

        act(() => result.current.start("https://github.com/anolilab/neore"));

        await waitFor(() => expect(result.current.state).toEqual({ directory: "neore", kind: "done" }));

        expect(backend.sent).toEqual([{ repo: "https://github.com/anolilab/neore", threadId: "thread-1" }]);
    });

    it("reports a failure with the computer's reason", async () => {
        backend.statuses = [{ reason: "git is not installed on this computer", state: "failed" }];

        const { result } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state).toEqual({ kind: "failed", reason: "git is not installed on this computer" }));
    });

    it("asks again while the clone runs, and stops once it is done", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.statuses = [{ state: "running" }, { state: "running" }, { state: "done" }];

        const { result } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state.kind).toBe("running"));

        await act(async () => {
            await vi.advanceTimersByTimeAsync(CLONE_POLL_MS * 3);
        });

        await waitFor(() => expect(result.current.state.kind).toBe("done"));

        const { reads } = backend;

        await act(async () => {
            await vi.advanceTimersByTimeAsync(CLONE_POLL_MS * 5);
        });

        expect(backend.reads).toBe(reads);
        vi.useRealTimers();
    });

    it.each(["busy", "offline", "outdated", "unpaired", "ended", "invalid"] as const)("reports a %s refusal and reads nothing", async (reason) => {
        backend.send = async () => {
            return { reason, sent: false };
        };

        const { result } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state).toEqual({ kind: "refused", reason }));

        expect(backend.reads).toBe(0);
    });

    it("says it has no answer when the first status read fails, instead of running for good", async () => {
        backend.readFails = true;

        const { result } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state).toEqual({ kind: "unknown" }));
    });

    it("gives up after the wait and stops asking, even when the first read never answers", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.statuses = [{ state: "running" }];

        const { result } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state.kind).toBe("running"));

        await act(async () => {
            await vi.advanceTimersByTimeAsync(CLONE_WAIT_MS + CLONE_POLL_MS);
        });

        await waitFor(() => expect(result.current.state).toEqual({ kind: "unknown" }));

        const { reads } = backend;

        await act(async () => {
            await vi.advanceTimersByTimeAsync(CLONE_POLL_MS * 5);
        });

        expect(backend.reads).toBe(reads);
        vi.useRealTimers();
    });

    it("gives up after the wait when the first read never returns", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.hangs = true;

        const { result } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state.kind).toBe("running"));

        await act(async () => {
            await vi.advanceTimersByTimeAsync(CLONE_WAIT_MS + 1000);
        });

        await waitFor(() => expect(result.current.state).toEqual({ kind: "unknown" }));
        vi.useRealTimers();
    });

    it.each([
        [{ code: "FORBIDDEN" }, { kind: "refused", reason: "locked" }],
        [{ data: { code: "FORBIDDEN" } }, { kind: "refused", reason: "locked" }],
        [{ code: "TOO_MANY_REQUESTS" }, { kind: "refused", reason: "rate_limited" }],
        [{ code: "NOT_FOUND" }, { kind: "refused" }],
        [{ code: "BAD_REQUEST" }, { kind: "refused" }],
    ])("reports a refusal the backend raised (%j) as one, not as a lost connection", async (error, expected) => {
        backend.send = async () => {
            throw Object.assign(new Error("refused"), error);
        };

        const { result } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state).toEqual(expected));
        expect(backend.reads).toBe(0);
    });

    it("says it has no answer when a read fails after one said running, and stops asking", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.statuses = [{ state: "running" }];

        const { result } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state.kind).toBe("running"));

        backend.readFails = true;

        await act(async () => {
            await vi.advanceTimersByTimeAsync(CLONE_POLL_MS * 2);
        });

        await waitFor(() => expect(result.current.state).toEqual({ kind: "unknown" }));

        const { reads } = backend;

        await act(async () => {
            await vi.advanceTimersByTimeAsync(CLONE_POLL_MS * 5);
        });

        expect(backend.reads).toBe(reads);
        vi.useRealTimers();
    });

    it.each([
        ["done", "Clone finished"],
        ["failed", "Clone did not finish"],
    ] as const)("tells the desktop shell once when a clone it watched run is %s", async (outcome, title) => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.statuses = [{ state: "running" }, { state: outcome }];

        const { result } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state.kind).toBe("running"));

        expect(notify).not.toHaveBeenCalled();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(CLONE_POLL_MS * 2);
        });

        await waitFor(() => expect(result.current.state.kind).toBe(outcome));

        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith({ title });
        vi.useRealTimers();
    });

    it("reads a clone's answer again when the chat is opened again, until the person has seen it", async () => {
        backend.statuses = [{ state: "done" }];

        const { result, unmount } = mountClone("thread-1", "session-1");

        act(() => result.current.start("https://github.com/a/b"));
        await waitFor(() => expect(result.current.state.kind).toBe("done"));

        // The person went to another chat: the hook is gone, and a new one is made when they come back.
        unmount();

        const { result: back, unmount: leaveAgain } = mountClone("thread-1", "session-1");

        await waitFor(() => expect(back.current.state).toEqual({ directory: "neore", kind: "done" }));

        act(() => back.current.reset());
        leaveAgain();

        expect(mountClone("thread-1", "session-1").result.current.state).toEqual({ kind: "idle" });
    });

    it("shows how a clone ended when the person left while it ran and comes back after, with the same query cache", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.statuses = [{ state: "running" }, { state: "done" }];

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const shared = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

        try {
            const { result, unmount } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper: shared });

            act(() => result.current.start("https://github.com/a/b"));
            await waitFor(() => expect(result.current.state.kind).toBe("running"));
            unmount();

            const { result: back } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper: shared });

            await act(async () => {
                await vi.advanceTimersByTimeAsync(CLONE_POLL_MS * 2);
            });

            await waitFor(() => expect(back.current.state).toEqual({ directory: "neore", kind: "done" }));
        } finally {
            vi.useRealTimers();
        }
    });

    it("remembers a clone whose answer arrives after the person has left the chat", async () => {
        backend.statuses = [{ state: "done" }];

        const answers: ((value: unknown) => void)[] = [];

        backend.send = () =>
            new Promise((resolve) => {
                answers.push(resolve);
            });

        const { result, unmount } = mountClone("thread-1", "session-1");

        act(() => result.current.start("https://github.com/a/b"));
        await waitFor(() => expect(result.current.state.kind).toBe("sending"));
        // The person went to another chat before the backend answered.
        unmount();

        await act(async () => {
            answers[0]?.({ callId: "call-1", directory: "neore", sent: true });
            await Promise.resolve();
        });

        const { result: back } = mountClone("thread-1", "session-1");

        await waitFor(() => expect(back.current.state).toEqual({ directory: "neore", kind: "done" }));
    });

    it("keeps a clone the person has not seen when a page that came back before its answer is dismissed", async () => {
        backend.statuses = [{ state: "done" }];

        const answers: ((value: unknown) => void)[] = [];

        backend.send = () =>
            new Promise((resolve) => {
                answers.push(resolve);
            });

        const { result, unmount } = mountClone("thread-1", "session-1");

        act(() => result.current.start("https://github.com/a/b"));
        await waitFor(() => expect(result.current.state.kind).toBe("sending"));
        unmount();

        // Back in the chat before the backend answered: this page has nothing to show yet.
        const { result: early, unmount: leaveEarly } = mountClone("thread-1", "session-1");

        await act(async () => {
            answers[0]?.({ callId: "call-1", directory: "neore", sent: true });
            await Promise.resolve();
        });

        act(() => early.current.reset());
        leaveEarly();

        const { result: later } = mountClone("thread-1", "session-1");

        await waitFor(() => expect(later.current.state).toEqual({ directory: "neore", kind: "done" }));
    });

    it("does not remember a clone whose answer arrives after the session ended", async () => {
        const answers: ((value: unknown) => void)[] = [];

        backend.send = () =>
            new Promise((resolve) => {
                answers.push(resolve);
            });

        const { result, unmount } = mountClone("thread-1", "session-1");

        act(() => result.current.start("https://github.com/a/b"));
        await waitFor(() => expect(result.current.state.kind).toBe("sending"));
        unmount();

        // Another account signed in on this tab before the answer came.
        clearClones();

        await act(async () => {
            answers[0]?.({ callId: "call-1", directory: "neore", sent: true });
            await Promise.resolve();
        });

        expect(mountClone("thread-1", "session-1").result.current.state).toEqual({ kind: "idle" });
        expect(sessionStorage).toHaveLength(0);
    });

    it("does not show a remembered clone for another session or chat, or one that is old", async () => {
        backend.statuses = [{ state: "done" }];

        const { result, unmount } = mountClone("thread-1", "session-1");

        act(() => result.current.start("https://github.com/a/b"));
        await waitFor(() => expect(result.current.state.kind).toBe("done"));
        unmount();

        expect(mountClone("thread-1", "session-2").result.current.state).toEqual({ kind: "idle" });
        expect(mountClone("thread-2", "session-1").result.current.state).toEqual({ kind: "idle" });

        vi.useFakeTimers({ now: Date.now() + CLONE_MEMORY_MS + 1000, shouldAdvanceTime: true });

        try {
            expect(mountClone("thread-1", "session-1").result.current.state).toEqual({ kind: "idle" });
        } finally {
            vi.useRealTimers();
        }
    });

    it("keeps nothing for a request the backend refused", async () => {
        backend.send = async () => {
            return { reason: "busy", sent: false };
        };

        const { result, unmount } = mountClone("thread-1", "session-1");

        act(() => result.current.start("https://github.com/a/b"));
        await waitFor(() => expect(result.current.state.kind).toBe("refused"));
        unmount();

        expect(mountClone("thread-1", "session-1").result.current.state).toEqual({ kind: "idle" });
    });

    it("reports a request that never reached the backend, and clears on reset", async () => {
        backend.send = async () => {
            throw new Error("offline");
        };

        const { result } = renderHook(() => useHostClone("thread-1", "session-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state).toEqual({ kind: "unreachable" }));

        act(() => result.current.reset());

        expect(result.current.state).toEqual({ kind: "idle" });
    });
});

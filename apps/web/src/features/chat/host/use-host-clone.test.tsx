/**
 * The clone hook: the mutation that queues the clone, then the status read, asked again only while the clone is running.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import useHostClone, { CLONE_POLL_MS, CLONE_WAIT_MS } from "./use-host-clone";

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

const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

beforeEach(() => {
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

        const { result } = renderHook(() => useHostClone("thread-1"), { wrapper });

        expect(result.current.state).toEqual({ kind: "idle" });

        act(() => result.current.start("https://github.com/anolilab/neore"));

        await waitFor(() => expect(result.current.state).toEqual({ directory: "neore", kind: "done" }));

        expect(backend.sent).toEqual([{ repo: "https://github.com/anolilab/neore", threadId: "thread-1" }]);
    });

    it("reports a failure with the computer's reason", async () => {
        backend.statuses = [{ reason: "git is not installed on this computer", state: "failed" }];

        const { result } = renderHook(() => useHostClone("thread-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state).toEqual({ kind: "failed", reason: "git is not installed on this computer" }));
    });

    it("asks again while the clone runs, and stops once it is done", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.statuses = [{ state: "running" }, { state: "running" }, { state: "done" }];

        const { result } = renderHook(() => useHostClone("thread-1"), { wrapper });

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

        const { result } = renderHook(() => useHostClone("thread-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state).toEqual({ kind: "refused", reason }));

        expect(backend.reads).toBe(0);
    });

    it("says it has no answer when the first status read fails, instead of running for good", async () => {
        backend.readFails = true;

        const { result } = renderHook(() => useHostClone("thread-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state).toEqual({ kind: "unknown" }));
    });

    it("gives up after the wait and stops asking, even when the first read never answers", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.statuses = [{ state: "running" }];

        const { result } = renderHook(() => useHostClone("thread-1"), { wrapper });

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

        const { result } = renderHook(() => useHostClone("thread-1"), { wrapper });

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
        [{ code: "NOT_FOUND" }, { kind: "refused" }],
        [{ code: "BAD_REQUEST" }, { kind: "refused" }],
    ])("reports a refusal the backend raised (%j) as one, not as a lost connection", async (error, expected) => {
        backend.send = async () => {
            throw Object.assign(new Error("refused"), error);
        };

        const { result } = renderHook(() => useHostClone("thread-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state).toEqual(expected));
        expect(backend.reads).toBe(0);
    });

    it("says it has no answer when a read fails after one said running, and stops asking", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.statuses = [{ state: "running" }];

        const { result } = renderHook(() => useHostClone("thread-1"), { wrapper });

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

    it("reports a request that never reached the backend, and clears on reset", async () => {
        backend.send = async () => {
            throw new Error("offline");
        };

        const { result } = renderHook(() => useHostClone("thread-1"), { wrapper });

        act(() => result.current.start("https://github.com/a/b"));

        await waitFor(() => expect(result.current.state).toEqual({ kind: "unreachable" }));

        act(() => result.current.reset());

        expect(result.current.state).toEqual({ kind: "idle" });
    });
});

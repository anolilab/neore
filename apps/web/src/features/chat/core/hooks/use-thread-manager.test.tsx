// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadMetadata } from "../stores/thread-store";

// Threads the server refuses to delete (an admin acting as the owner is refused).
const refused = new Set<string>();
// Threads refused while a model request is being sent for them: how many more tries are refused, and every try made.
const busy = new Map<string, number>();
const tries: string[] = [];
const navigate = vi.fn();

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: (options: { fn: string }) => {
            return {
                mutateAsync: async (args: { threadId: string }) => {
                    if (options.fn === "softDelete") {
                        tries.push(args.threadId);
                    }

                    if (options.fn === "softDelete" && refused.has(args.threadId)) {
                        throw new Error("FORBIDDEN");
                    }

                    const refusals = busy.get(args.threadId) ?? 0;

                    if (options.fn === "softDelete" && refusals > 0) {
                        busy.set(args.threadId, refusals - 1);

                        throw Object.assign(new Error("A title is being generated for this chat. Try again in a moment."), {
                            code: "CONFLICT",
                            data: { code: "MODEL_REQUEST_IN_FLIGHT" },
                        });
                    }

                    return args.threadId;
                },
            };
        },
        useQueryClient: () => {
            return { setQueryData: vi.fn() };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => navigate };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    functions: {
                        branchThread: {
                            mutationOptions: () => {
                                return { fn: "branch" };
                            },
                        },
                        softDeleteThread: {
                            mutationOptions: () => {
                                return { fn: "softDelete" };
                            },
                        },
                    },
                },
            };
        },
        useLunora: () => {
            return { query: vi.fn() };
        },
    };
});

vi.mock("@/features/chat/split/split-layout-store", () => {
    return {
        forgetDeletedChats: async () => undefined,
        routeIsOn: () => true,
        survivingPaneAfterDelete: async () => undefined,
    };
});

vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});

vi.mock("@/lib/logger", () => {
    return { providerLogger: { error: vi.fn() } };
});

vi.mock("./use-all-threads-data", () => {
    return {
        default: () => {
            return {
                hasMore: false,
                lunora: [
                    { _creationTime: 1, _id: "root", parentThreadIds: [] },
                    { _creationTime: 2, _id: "child", parentThreadIds: ["root"] },
                ],
            };
        },
    };
});

const { default: useThreadStore } = await import("../stores/thread-store");
const { useThreadManager } = await import("./use-thread-manager");

const metadata = (title: string, parentThreadId?: string): ThreadMetadata => {
    return { createdAt: new Date(0), lastActivity: new Date(0), parentThreadId, status: "active", title };
};

const flush = () =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
    });

describe("useThreadManager deleteBranch", () => {
    beforeEach(() => {
        refused.clear();
        busy.clear();
        tries.length = 0;
        navigate.mockClear();
        useThreadStore.setState({
            optimisticDeletions: new Set(),
            threadMetadata: new Map([
                ["child", metadata("Child", "root")],
                ["root", metadata("Root")],
            ]),
        });
    });

    it("brings a refused thread back, keeps its metadata and stays on it", async () => {
        expect.assertions(4);

        refused.add("root");
        refused.add("child");

        const { result } = renderHook(() => useThreadManager(true, "root"));
        let outcome: Awaited<ReturnType<typeof result.current.deleteBranch>> | undefined;

        await act(async () => {
            outcome = await result.current.deleteBranch("root");
        });
        await flush();

        expect(outcome).toStrictEqual({ busy: false, deletedIds: [], threadDeleted: false });
        expect(useThreadStore.getState().optimisticDeletions.size).toBe(0);
        expect([...useThreadStore.getState().threadMetadata.keys()]).toStrictEqual(["child", "root"]);
        expect(navigate).not.toHaveBeenCalled();
    });

    it("reports the branches deleted when only the thread is refused", async () => {
        expect.assertions(3);

        refused.add("root");

        const { result } = renderHook(() => useThreadManager(true, "root"));
        let outcome: Awaited<ReturnType<typeof result.current.deleteBranch>> | undefined;

        await act(async () => {
            outcome = await result.current.deleteBranch("root");
        });

        expect(outcome).toStrictEqual({ busy: false, deletedIds: ["child"], threadDeleted: false });
        expect([...useThreadStore.getState().optimisticDeletions]).toStrictEqual(["child"]);
        expect([...useThreadStore.getState().threadMetadata.keys()]).toStrictEqual(["root"]);
    });

    it("lists the thread first when it and its branches are deleted, and leaves it", async () => {
        expect.assertions(2);

        const { result } = renderHook(() => useThreadManager(true, "root"));
        let outcome: Awaited<ReturnType<typeof result.current.deleteBranch>> | undefined;

        await act(async () => {
            outcome = await result.current.deleteBranch("root");
        });
        await flush();

        expect(outcome).toStrictEqual({ busy: false, deletedIds: ["root", "child"], threadDeleted: true });
        expect(navigate).toHaveBeenCalledWith({ replace: true, to: "/chat" });
    });

    describe("while a model request is being sent for the chat", () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        it("asks again after a wait, keeps the chat hidden meanwhile, and ends with no message", async () => {
            expect.assertions(7);
            vi.useFakeTimers();
            busy.set("root", 2);

            const { result } = renderHook(() => useThreadManager(true, "root"));
            const pending = result.current.deleteBranch("root");

            // The first try was refused and the wait has begun: the chat has not come back.
            await vi.advanceTimersByTimeAsync(500);
            expect(tries.filter((id) => id === "root")).toHaveLength(1);
            expect(useThreadStore.getState().optimisticDeletions.has("root")).toBe(true);

            await vi.advanceTimersByTimeAsync(20_000);

            const outcome = await pending;

            expect(outcome).toStrictEqual({ busy: false, deletedIds: ["root", "child"], threadDeleted: true });
            expect(tries.filter((id) => id === "root")).toHaveLength(3);
            expect(useThreadStore.getState().optimisticDeletions.has("root")).toBe(true);
            expect([...useThreadStore.getState().threadMetadata.keys()]).toStrictEqual([]);
            // Where the person is sent is the same as for a delete that went through at once.
            expect(navigate).toHaveBeenCalledWith({ replace: true, to: "/chat" });
        });

        it("brings the chat back and says it is busy once the last wait is spent", async () => {
            expect.assertions(4);
            vi.useFakeTimers();
            busy.set("root", Infinity);

            const { result } = renderHook(() => useThreadManager(true, "root"));
            const pending = result.current.deleteBranch("root");

            await vi.advanceTimersByTimeAsync(30_000);

            const outcome = await pending;

            expect(outcome).toStrictEqual({ busy: true, deletedIds: ["child"], threadDeleted: false });
            expect(tries.filter((id) => id === "root")).toHaveLength(8);
            expect([...useThreadStore.getState().optimisticDeletions]).toStrictEqual(["child"]);
            expect(navigate).not.toHaveBeenCalled();
        });

        it("does not ask again after a refusal for another reason", async () => {
            expect.assertions(2);
            vi.useFakeTimers();
            refused.add("root");

            const { result } = renderHook(() => useThreadManager(true, "root"));
            const pending = result.current.deleteBranch("root");

            await vi.advanceTimersByTimeAsync(30_000);

            const outcome = await pending;

            expect(outcome.busy).toBe(false);
            expect(tries.filter((id) => id === "root")).toHaveLength(1);
        });
    });
});

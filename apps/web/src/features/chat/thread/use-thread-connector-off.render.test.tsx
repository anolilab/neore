/**
 * Which chats let the person turn a connected app off, which apps are offered, and what a toggle writes. Nothing is offered unless the
 * rollout flag is on, the chat exists and it is the signed-in person's own: the owner alone changes the list.
 */
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const backend = vi.hoisted(() => {
    return {
        catalog: [] as unknown[],
        catalogReads: 0,
        flag: true,
        off: [] as string[],
        threadId: "thread-1" as string | undefined,
        threadOwner: "user-a",
        turned: [] as unknown[],
        userId: "user-a",
    };
});

vi.mock("sonner", () => {
    return { toast: { error: vi.fn() } };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: backend.userId } } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { thread: { disabledConnectors: backend.off, userId: backend.threadOwner }, threadId: backend.threadId };
        },
    };
});
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});
vi.mock("@/hooks/use-relay-flags", () => {
    return {
        useRelayFlag: () => {
            return { isChecking: backend.flag === undefined, isOn: backend.flag === true };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    functions: { getThread: { queryKey: () => ["thread"] } },
                    thread_servers: {
                        setThreadServerOff: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async (args: unknown) => {
                                        backend.turned.push(args);

                                        return null;
                                    },
                                };
                            },
                        },
                    },
                },
                connectors: {
                    user_connectors: {
                        listConnectorCatalog: {
                            // As the real one: the skip token is handed straight on as the query function, so nothing is read.
                            queryOptions: (args: unknown) => {
                                return {
                                    queryFn:
                                        args === skipToken
                                            ? skipToken
                                            : async () => {
                                                  backend.catalogReads += 1;

                                                  return backend.catalog;
                                              },
                                    queryKey: ["catalog", args === skipToken ? "skip" : "read"],
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const { default: useThreadConnectorOff } = await import("./use-thread-connector-off");

const entry = (slug: string, name: string, status: "connected" | "disconnected" | "expired" | null) => {
    return { connection: status === null ? null : { status }, icon: `https://icons.example/${slug}.png`, name, slug };
};

const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

beforeEach(() => {
    backend.catalog = [
        entry("notion", "Notion", "connected"),
        entry("linear", "Linear", "disconnected"),
        entry("slack", "Slack", null),
        entry("gmail", "Gmail", "expired"),
    ];
    backend.catalogReads = 0;
    backend.flag = true;
    backend.off = [];
    backend.threadId = "thread-1";
    backend.threadOwner = "user-a";
    backend.turned = [];
    backend.userId = "user-a";
});

describe("useThreadConnectorOff", () => {
    it("offers the apps the person is connected to, signed out ones too, with their icons", async () => {
        const { result } = renderHook(() => useThreadConnectorOff({ withCatalog: true }), { wrapper });

        expect(result.current.available).toBe(true);
        await waitFor(() => {
            expect(result.current.connectors.map((connector) => connector.slug)).toStrictEqual(["notion", "gmail"]);
        });
        expect(result.current.connectors[0]).toStrictEqual({ icon: "https://icons.example/notion.png", name: "Notion", slug: "notion" });
    });

    it("reads the catalog only when asked for it", async () => {
        const { result } = renderHook(() => useThreadConnectorOff(), { wrapper });

        expect(result.current.available).toBe(true);
        expect(result.current.connectors).toStrictEqual([]);
        expect(backend.catalogReads).toBe(0);
    });

    it("tells which apps the chat's list turns off", () => {
        backend.off = ["connector:notion", "server:gmail"];

        const { result } = renderHook(() => useThreadConnectorOff(), { wrapper });

        expect(result.current.isOff("notion")).toBe(true);
        expect(result.current.isOff("gmail")).toBe(false);
    });

    it("writes one connector entry for the open chat, off and back on", async () => {
        const { result } = renderHook(() => useThreadConnectorOff(), { wrapper });

        result.current.setOff("notion", true);
        await waitFor(() => {
            expect(backend.turned).toHaveLength(1);
        });
        result.current.setOff("notion", false);
        await waitFor(() => {
            expect(backend.turned).toHaveLength(2);
        });

        expect(backend.turned).toStrictEqual([
            { kind: "connector", name: "notion", off: true, threadId: "thread-1" },
            { kind: "connector", name: "notion", off: false, threadId: "thread-1" },
        ]);
    });

    it.each([
        [
            "the rollout flag is off",
            () => {
                backend.flag = false;
            },
        ],
        [
            "the chat does not exist yet",
            () => {
                backend.threadId = undefined;
            },
        ],
        [
            "the chat is someone else's",
            () => {
                backend.threadOwner = "user-b";
            },
        ],
    ])("offers nothing, and reads no catalog, when %s", async (_name, setUp) => {
        setUp();

        const { result } = renderHook(() => useThreadConnectorOff({ withCatalog: true }), { wrapper });

        expect(result.current.available).toBe(false);
        expect(result.current.connectors).toStrictEqual([]);
        expect(backend.catalogReads).toBe(0);
    });
});

// @vitest-environment jsdom

/**
 * The desktop shell's "reply ready" notice follows a stream's end, not a change of chat. The provider is not remounted when the
 * open chat changes and its active stream follows the open chat, so leaving a streaming chat for an idle one reads as "no
 * stream": that must announce nothing for the chat just opened, and the streaming chat's own end must still announce.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatProvider } from "./chat-context";

const { hydrated, notifyNative, streams } = vi.hoisted(() => {
    return {
        hydrated: { messages: [] as { id: string; parts: unknown[]; role: string; status: string; text: string }[] },
        notifyNative: vi.fn(),
        streams: {} as Record<string, { streamId: string } | null>,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/lib/env", () => {
    return { default: { VITE_LLM_GATEWAY_URL: "https://gateway.test" } };
});
vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => vi.fn() };
});
vi.mock("@/lib/lunora/crpc", () => {
    // A path-aware stand-in: every procedure answers `null`, except the active-stream query, which answers from `streams`.
    const node = (path: string): unknown =>
        new Proxy(() => {}, {
            apply: (_target, _this, args: unknown[]) =>
                args.length === 0 ? [] : { mutationFn: async () => {}, queryFn: async () => null, queryKey: ["crpc"] },
            get: (_target, key) => {
                if (key === "queryOptions") {
                    return (args: { threadId?: string } | undefined) => {
                        return {
                            queryFn: async () => (path.endsWith("getActiveStreamForThread") && args?.threadId ? (streams[args.threadId] ?? null) : null),
                            queryKey: ["crpc", path, args?.threadId ?? null],
                        };
                    };
                }

                if (key === "mutationOptions" || key === "queryKey") {
                    return () => {
                        return { mutationFn: async () => {}, queryFn: async () => null, queryKey: ["crpc"] };
                    };
                }

                return node(`${path}.${String(key)}`);
            },
        });

    return {
        useCRPC: () => node(""),
        useLunora: () => {
            return { getAuthToken: () => "token" };
        },
    };
});
vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});
vi.mock("@/lib/native/bridge", () => {
    return { notifyNative, shouldNotifyReplyFinished: () => true };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: undefined };
        },
    };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                hooks: {
                    useSession: () => {
                        return { data: { user: { id: "u1" } }, refetch: vi.fn() };
                    },
                },
            };
        },
    };
});
vi.mock("@/features/local-models/hooks/use-local-model-turn", () => {
    return {
        default: () => {
            return { cancel: vi.fn(), isStreaming: false, send: vi.fn(), streamingMessage: null, target: null };
        },
    };
});
vi.mock("../utils/language-utilities", () => {
    return { mapNavigatorLanguage: () => "en-US" };
});
vi.mock("../hooks/use-hydrated-messages", () => {
    return {
        default: () => {
            return { loadMore: vi.fn(), messages: hydrated.messages, status: "Exhausted" };
        },
    };
});

const reply = { id: "m2", parts: [], role: "assistant", status: "success", text: "hello" };

const server = setupServer();

/** Lets the queries and effects that a change set going finish. */
const settle = async (): Promise<void> => {
    await act(async () => {
        await Promise.resolve();
    });
};

beforeAll(() => {
    server.listen({ onUnhandledFrame: "error" });
});
afterAll(() => {
    server.close();
});

const view = (client: QueryClient, threadId: string) => (
    <QueryClientProvider client={client}>
        <ChatProvider initialThread={{ _id: threadId, mode: "text", model: "gpt-turn-test" } as never} jwtToken="token" threadId={threadId}>
            <span />
        </ChatProvider>
    </QueryClientProvider>
);

describe("ChatProvider's reply-ready notice", () => {
    beforeEach(() => {
        hydrated.messages = [reply];
        notifyNative.mockClear();
        streams["thread-a"] = { streamId: "stream-a" };
        streams["thread-b"] = null;
    });
    afterEach(() => {
        server.resetHandlers();
    });

    it("announces nothing when the open chat changes from a streaming chat to an idle one", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const { rerender } = render(view(client, "thread-a"));

        // The streaming chat's stream is known before the switch.
        await waitFor(() => {
            expect(client.getQueryData(["crpc", ".chat.streaming.getActiveStreamForThread", "thread-a"])).toStrictEqual({ streamId: "stream-a" });
        });
        await settle();

        rerender(view(client, "thread-b"));
        await settle();

        expect(notifyNative).not.toHaveBeenCalled();
    });

    it("still announces the end of the open chat's own stream", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

        render(view(client, "thread-a"));
        await waitFor(() => {
            expect(client.getQueryData(["crpc", ".chat.streaming.getActiveStreamForThread", "thread-a"])).toStrictEqual({ streamId: "stream-a" });
        });
        await settle();

        act(() => {
            client.setQueryData(["crpc", ".chat.streaming.getActiveStreamForThread", "thread-a"], null);
        });
        await waitFor(() => {
            expect(notifyNative).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: "/chat/thread-a", title: "Reply ready" }));
        });
    });

    it("announces the streaming chat's end once, for that chat, after a visit to another chat and back", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const key = ["crpc", ".chat.streaming.getActiveStreamForThread", "thread-a"];
        const { rerender } = render(view(client, "thread-a"));

        await waitFor(() => {
            expect(client.getQueryData(key)).toStrictEqual({ streamId: "stream-a" });
        });
        await settle();

        rerender(view(client, "thread-b"));
        await settle();
        rerender(view(client, "thread-a"));
        await settle();

        expect(notifyNative).not.toHaveBeenCalled();

        act(() => {
            client.setQueryData(key, null);
        });

        await waitFor(() => {
            expect(notifyNative).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: "/chat/thread-a" }));
        });
    });
});

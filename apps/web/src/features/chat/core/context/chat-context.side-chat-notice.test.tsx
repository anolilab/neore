// @vitest-environment jsdom

/**
 * A side chat's reply is announced once, as a side chat's: each shown chat has its own provider (the split view's panes), so a
 * main chat and its side chat that end together raise one notice and one toast each, the side chat's saying so and opening it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { setupServer } from "msw/node";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatProvider } from "./chat-context";

const { notifyNative, replies, settings, streams, toastError, toastSuccess } = vi.hoisted(() => {
    return {
        notifyNative: vi.fn(),
        replies: {} as Record<string, string>,
        settings: { data: undefined as Record<string, boolean> | undefined },
        streams: {} as Record<string, { streamId: string } | null>,
        toastError: vi.fn(),
        toastSuccess: vi.fn(),
    };
});

vi.mock("sonner", () => {
    return { toast: { error: toastError, success: toastSuccess, warning: vi.fn() } };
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
    // A path-aware stand-in: every procedure answers `null`, except the active-stream and pane-state queries.
    const answer = (path: string, threadId: string | undefined): unknown => {
        if (threadId === undefined) {
            return null;
        }

        if (path.endsWith("getActiveStreamForThread")) {
            return streams[threadId] ?? null;
        }

        return path.endsWith("getThreadPaneState") && threadId === "side" ? { relationship: { branchType: "side", parentThreadId: "main", threadId } } : null;
    };
    const node = (path: string): unknown =>
        new Proxy(() => {}, {
            apply: (_target, _this, args: unknown[]) =>
                args.length === 0 ? [] : { mutationFn: async () => {}, queryFn: async () => null, queryKey: ["crpc"] },
            get: (_target, key) => {
                if (key === "queryOptions") {
                    return (args: { threadId?: string } | undefined) => {
                        return { queryFn: async () => answer(path, args?.threadId), queryKey: ["crpc", path, args?.threadId ?? null] };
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
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});
vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});
vi.mock("@/lib/native/bridge", () => {
    return { notifyNative, shouldNotifyReplyFinished: () => true };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => settings,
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
        default: ({ threadId }: { threadId: string }) => {
            const status = replies[threadId] ?? "success";

            return { loadMore: vi.fn(), messages: [{ id: `${threadId}-reply`, parts: [], role: "assistant", status, text: "hello" }], status: "Exhausted" };
        },
    };
});

const server = setupServer();

const view = (client: QueryClient) => (
    <QueryClientProvider client={client}>
        {["main", "side"].map((threadId) => (
            <ChatProvider
                initialThread={{ _id: threadId, mode: "text", model: "gpt-turn-test" } as never}
                jwtToken="token"
                key={threadId}
                splitPane
                threadId={threadId}
            >
                <span />
            </ChatProvider>
        ))}
    </QueryClientProvider>
);

const streamKey = (threadId: string) => ["crpc", ".chat.streaming.getActiveStreamForThread", threadId];

/** Streams a reply into both chats, then ends both with the side chat's reply in `sideStatus`. */
const runBoth = async (sideStatus: "error" | "success"): Promise<void> => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    streams.main = { streamId: "stream-main" };
    streams.side = { streamId: "stream-side" };
    render(view(client));
    await waitFor(() => {
        expect(client.getQueryData(streamKey("main"))).toStrictEqual({ streamId: "stream-main" });
        expect(client.getQueryData(streamKey("side"))).toStrictEqual({ streamId: "stream-side" });
        // The side chat is known to be one before its reply ends.
        expect(client.getQueryData(["crpc", ".chat.composite.getThreadPaneState", "side"])).toMatchObject({ relationship: { branchType: "side" } });
    });
    await act(async () => {
        await Promise.resolve();
    });

    replies.side = sideStatus;

    act(() => {
        client.setQueryData(streamKey("main"), null);
        client.setQueryData(streamKey("side"), null);
    });
};

beforeAll(() => {
    server.listen({ onUnhandledFrame: "error" });
});
afterAll(() => {
    server.close();
});

describe("ChatProvider's announcements of a side chat", () => {
    beforeEach(() => {
        notifyNative.mockClear();
        toastError.mockClear();
        toastSuccess.mockClear();
        settings.data = {};
        delete replies.side;
    });

    it("announces each finished reply once, the side chat's as a side chat's that opens it", async () => {
        await runBoth("success");

        await waitFor(() => {
            expect(notifyNative).toHaveBeenCalledTimes(2);
        });
        expect(notifyNative).toHaveBeenCalledWith({ body: "Your answer in Neore has finished.", path: "/chat/main", title: "Reply ready" });
        expect(notifyNative).toHaveBeenCalledWith({ body: "Your answer in Neore has finished.", path: "/chat/side", title: "Side chat reply ready" });
        expect(toastSuccess).toHaveBeenCalledTimes(2);
        expect(toastSuccess).toHaveBeenCalledWith("A chat reply finished");
        expect(toastSuccess).toHaveBeenCalledWith("Side chat reply ready");
        expect(toastError).not.toHaveBeenCalled();
    });

    it("announces a side chat's failed reply as one", async () => {
        await runBoth("error");

        await waitFor(() => {
            expect(notifyNative).toHaveBeenCalledTimes(2);
        });
        expect(notifyNative).toHaveBeenCalledWith({ body: "The reply ended with an error.", path: "/chat/side", title: "Side chat failed" });
        expect(toastError).toHaveBeenCalledExactlyOnceWith("Side chat failed");
    });

    it("leaves a failed side chat unannounced once the failed switches are off", async () => {
        settings.data = { chatFailedToastEnabled: false, pushFailedEnabled: false };

        await runBoth("error");

        await waitFor(() => {
            expect(notifyNative).toHaveBeenCalledTimes(1);
        });
        expect(notifyNative).toHaveBeenCalledWith({ body: "Your answer in Neore has finished.", path: "/chat/main", title: "Reply ready" });
        expect(toastError).not.toHaveBeenCalled();
    });
});

// @vitest-environment jsdom

/**
 * A Stop pressed before `/chat/media` has taken the request. The server ignores a stop recorded before it took a run's request (a stop of an
 * older run must not stop a later one), so such a Stop was lost. While the kick-off is in flight Stop aborts the request (treated as
 * "never started": no error, no run) and keeps the press for that turn, so a run that had landed after all is stopped when its placeholder
 * shows. A later turn is not touched.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { useEffect } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { useModelStore } from "../stores/model-store";
import { ChatProvider, useChatActions, useChatError, useChatIsStreaming } from "./chat-context";

const calls = vi.hoisted(() => [] as { args: unknown; path: string }[]);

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
    // Every procedure answers with options whose mutation records its path and arguments.
    const node = (path: string[]): unknown =>
        new Proxy(() => {}, {
            apply: (_target, _this, args: unknown[]) =>
                args.length === 0 ? [] : { mutationFn: async () => {}, queryFn: async () => null, queryKey: ["crpc"] },
            get: (_target, key) => {
                if (key === "mutationOptions") {
                    return () => {
                        return {
                            mutationFn: async (args: unknown) => {
                                calls.push({ args, path: path.join(".") });

                                return { aborted: false, stopped: 0 };
                            },
                        };
                    };
                }

                return ["queryKey", "queryOptions"].includes(String(key))
                    ? () => {
                          return { queryFn: async () => null, queryKey: ["crpc"] };
                      }
                    : node([...path, String(key)]);
            },
        });

    return {
        useCRPC: () => node([]),
        useLunora: () => {
            return { getAuthToken: () => "token" };
        },
    };
});
vi.mock("@neore/client-runtime", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("@neore/client-runtime")>()),
        currentUnlockProof: () => undefined,
        registerStreamOfThread: vi.fn(),
        withUnlockProofBody: (body: unknown) => body,
    };
});
vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});
vi.mock("@/lib/native/bridge", () => {
    return { notifyNative: vi.fn(), shouldNotifyReplyFinished: () => false };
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
            return { cancel: vi.fn(() => false), isStreaming: false, send: vi.fn(), streamingMessage: null, target: null };
        },
    };
});
vi.mock("../utils/language-utilities", () => {
    return { mapNavigatorLanguage: () => "en-US" };
});

const harness = vi.hoisted(() => {
    return { messages: [] as unknown[] };
});

vi.mock("../hooks/use-hydrated-messages", () => {
    return {
        default: () => {
            return { loadMore: vi.fn(), messages: harness.messages, status: "Exhausted" };
        },
    };
});

const server = setupServer();

beforeAll(() => {
    server.listen({ onUnhandledFrame: "error" });
});
afterAll(() => {
    server.close();
});

const holder: { cancel?: () => Promise<void>; error?: unknown; send?: (text: string) => Promise<unknown> } = {};

const Probe = () => {
    const { cancelStream, sendMessage } = useChatActions();
    const { error } = useChatError();
    const { isStreaming } = useChatIsStreaming();

    useEffect(() => {
        holder.send = sendMessage;
        holder.cancel = cancelStream;
        holder.error = error;
    }, [cancelStream, error, sendMessage]);

    return <p data-testid="state">{String(isStreaming)}</p>;
};

const client = new QueryClient();

/** A new element each time, so a rerender reaches the provider. */
const tree = () => (
    <QueryClientProvider client={client}>
        <ChatProvider jwtToken="token" model={"image-model" as never} threadId="thread-1">
            <Probe />
        </ChatProvider>
    </QueryClientProvider>
);

const placeholder = (runBy: string) => {
    return {
        id: "p1",
        parts: [{ providerMetadata: { neoreMedia: { numImages: 1, runBy } }, text: "__IMAGE_GENERATING__", type: "text" }],
        role: "assistant",
        status: "pending",
    };
};

const kickoff = vi.hoisted(() => {
    return { aborted: false, answer: undefined as undefined | (() => void), requests: 0 };
});

/** `/v1/chat` makes the reply; `/v1/chat/media` answers only when the test says so, and notes when its request is aborted. */
const startKickoff = async () => {
    server.use(
        http.post("https://gateway.test/v1/chat", () =>
            HttpResponse.json({ contentType: "image", messageId: "m1", streamingConfig: { contentType: "image", model: "image-model" }, threadId: "thread-1" }),
        ),
        http.post(
            "https://gateway.test/v1/chat/media",
            async ({ request }) =>
                await new Promise<Response>((resolve) => {
                    kickoff.requests += 1;
                    request.signal.addEventListener("abort", () => {
                        kickoff.aborted = true;
                        resolve(HttpResponse.error());
                    });
                    kickoff.answer = () => {
                        resolve(HttpResponse.json({ success: true }));
                    };
                }),
        ),
    );

    const view = render(tree());

    await act(async () => {
        useModelStore.setState({ threadModes: new Map([["thread-1", "image"]]) });
    });
    await act(async () => {
        await holder.send?.("draw a cat");
    });
    await waitFor(() => expect(kickoff.requests).toBe(1));

    return view;
};

const stopCalls = () => calls.filter((call) => call.path === "chat.media_stop.stopMediaGeneration");

beforeEach(() => {
    calls.length = 0;
    harness.messages = [];
    kickoff.aborted = false;
    kickoff.answer = undefined;
    kickoff.requests = 0;
});

afterEach(() => {
    server.resetHandlers();
});

describe("Stop while the media kick-off is in flight", () => {
    it("aborts the request, shows no error, and ends the pending state: the run never started", async () => {
        await startKickoff();

        expect(screen.getByTestId("state").textContent).toBe("true");

        await act(async () => {
            await holder.cancel?.();
        });
        await waitFor(() => expect(kickoff.aborted).toBe(true));

        expect(holder.error ?? null).toBeNull();
        expect(screen.getByTestId("state").textContent).toBe("false");
        // The usual stop is still asked for (a queued run of an earlier request), once.
        expect(stopCalls()).toHaveLength(1);
    });

    it("stops the run when its placeholder shows after all: the request had landed, and this stop is later than it", async () => {
        const view = await startKickoff();

        await act(async () => {
            await holder.cancel?.();
        });
        await waitFor(() => expect(kickoff.aborted).toBe(true));

        expect(stopCalls()).toHaveLength(1);

        harness.messages = [placeholder("u1")];
        view.rerender(tree());

        await waitFor(() => expect(stopCalls()).toHaveLength(2));

        // Once: later updates of the same row ask for nothing more.
        harness.messages = [{ ...placeholder("u1") }];
        view.rerender(tree());

        expect(stopCalls()).toHaveLength(2);
    });

    it("does not stop a run that is not the person's own when one shows", async () => {
        const view = await startKickoff();

        await act(async () => {
            await holder.cancel?.();
        });
        harness.messages = [placeholder("someone-else")];
        view.rerender(tree());

        expect(stopCalls()).toHaveLength(1);
    });

    it("leaves a later turn alone: its own run is not stopped by the earlier press", async () => {
        const view = await startKickoff();

        await act(async () => {
            await holder.cancel?.();
        });
        await waitFor(() => expect(kickoff.aborted).toBe(true));

        // The person sends again; that run's request is answered, and its placeholder shows.
        kickoff.aborted = false;
        kickoff.requests = 0;
        await act(async () => {
            await holder.send?.("draw a dog");
        });
        await waitFor(() => expect(kickoff.requests).toBe(1));
        await act(async () => {
            kickoff.answer?.();
        });
        harness.messages = [placeholder("u1")];
        view.rerender(tree());

        expect(stopCalls()).toHaveLength(1);
    });
});

describe("Stop after the media kick-off was answered", () => {
    it("does not abort anything and stops the run the usual way", async () => {
        const view = await startKickoff();

        await act(async () => {
            kickoff.answer?.();
        });
        await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("true"));
        harness.messages = [placeholder("u1")];
        view.rerender(tree());
        await act(async () => {
            await holder.cancel?.();
        });

        expect(kickoff.aborted).toBe(false);
        expect(stopCalls()).toHaveLength(1);
    });
});

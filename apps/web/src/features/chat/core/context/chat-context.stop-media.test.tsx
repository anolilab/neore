// @vitest-environment jsdom

/**
 * Stop is for what the chat is running. A text reply stops through the stream aborts, as before. An image, video or audio run is a job,
 * not a stream, so the stream aborts reach nothing of it: Stop in a media mode (or with a media placeholder still pending) asks the server
 * to stop the person's media runs of the chat, and calls no stream abort.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useModelStore } from "../stores/model-store";
import { ChatProvider, useChatActions } from "./chat-context";

const calls = vi.hoisted(() => [] as { args: unknown; path: string }[]);

const harness = vi.hoisted(() => {
    return { mediaStopHeld: undefined as Promise<void> | undefined, messages: [] as unknown[] };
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

                                // A media stop that is slow to answer.
                                if (path.at(-1) === "stopMediaGeneration") {
                                    await harness.mediaStopHeld;
                                }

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

vi.mock("../hooks/use-hydrated-messages", () => {
    return {
        default: () => {
            return { loadMore: vi.fn(), messages: harness.messages, status: "Exhausted" };
        },
    };
});

const holder: { cancel?: () => Promise<void> } = {};

const Probe = () => {
    const { cancelStream } = useChatActions();

    useEffect(() => {
        holder.cancel = cancelStream;
    }, [cancelStream]);

    return null;
};

const stop = async (mode: "audio" | "image" | "text" | "video") => {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ChatProvider jwtToken="token" model={"m" as never} threadId="thread-1">
                <Probe />
            </ChatProvider>
        </QueryClientProvider>,
    );

    // After the provider has mounted and settled its own state for the chat.
    await act(async () => {
        useModelStore.setState({ threadModes: new Map([["thread-1", mode]]) });
    });
    await act(async () => {
        await holder.cancel?.();
    });

    return calls.map((call) => call.path);
};

beforeEach(() => {
    calls.length = 0;
    harness.mediaStopHeld = undefined;
    harness.messages = [];
});

describe("Stop", () => {
    it.each(["image", "video", "audio"] as const)("in %s mode stops the media run on the server and aborts no stream", async (mode) => {
        await expect(stop(mode)).resolves.toEqual(["chat.media_stop.stopMediaGeneration"]);
        expect(calls[0]?.args).toMatchObject({ threadId: "thread-1" });
    });

    it("stops a media run whose placeholder is still pending after the composer went back to text mode", async () => {
        harness.messages = [{ id: "p1", parts: [{ text: "__IMAGE_GENERATING__", type: "text" }], role: "assistant", status: "pending" }];

        await expect(stop("text")).resolves.toEqual(["chat.media_stop.stopMediaGeneration"]);
    });

    it("stops a live text stream too, when the composer was switched to a media mode while it ran", async () => {
        harness.messages = [{ id: "m1", parts: [{ text: "Hel", type: "text" }], role: "assistant", status: "streaming" }];

        await expect(stop("image")).resolves.toEqual(["chat.media_stop.stopMediaGeneration", "chat.functions.abortStreamByMessageId"]);
    });

    it("stops a live text stream beside a stale media placeholder, both", async () => {
        harness.messages = [
            { id: "p1", parts: [{ text: "__IMAGE_GENERATING__", type: "text" }], role: "assistant", status: "pending" },
            { id: "m1", parts: [{ text: "Hel", type: "text" }], role: "assistant", status: "streaming" },
        ];

        await expect(stop("text")).resolves.toEqual(["chat.media_stop.stopMediaGeneration", "chat.functions.abortStreamByMessageId"]);
    });

    it("starts the text stream's abort without waiting for a slow media stop", async () => {
        const gate = { open: (): void => undefined };

        harness.mediaStopHeld = new Promise<void>((resolve) => {
            gate.open = resolve;
        });
        harness.messages = [
            { id: "p1", parts: [{ text: "__IMAGE_GENERATING__", type: "text" }], role: "assistant", status: "pending" },
            { id: "m1", parts: [{ text: "Hel", type: "text" }], role: "assistant", status: "streaming" },
        ];

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ChatProvider jwtToken="token" model={"m" as never} threadId="thread-1">
                    <Probe />
                </ChatProvider>
            </QueryClientProvider>,
        );
        await act(async () => {
            useModelStore.setState({ threadModes: new Map([["thread-1", "text"]]) });
        });

        let stopped: Promise<void> | undefined;

        await act(async () => {
            stopped = holder.cancel?.();
        });

        // The media stop has not answered, and the stream is already being aborted.
        expect(calls.map((call) => call.path)).toEqual(["chat.media_stop.stopMediaGeneration", "chat.functions.abortStreamByMessageId"]);

        gate.open();
        await act(async () => {
            await stopped;
        });
    });

    it("in text mode a streaming reply stops through the stream abort, as before, and the media stop is not called", async () => {
        harness.messages = [{ id: "m1", parts: [{ text: "Hel", type: "text" }], role: "assistant", status: "streaming" }];

        await expect(stop("text")).resolves.toEqual(["chat.functions.abortStreamByMessageId"]);
    });
});

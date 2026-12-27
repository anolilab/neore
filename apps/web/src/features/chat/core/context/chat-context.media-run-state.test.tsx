// @vitest-environment jsdom

/**
 * Stop is for what the chat is running. A text reply stops through the stream aborts, as before. An image, video or audio run is a job,
 * not a stream, so the stream aborts reach nothing of it: Stop in a media mode (or with a media placeholder still pending) asks the server
 * to stop the person's media runs of the chat, and calls no stream abort.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { useEffect } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PendingAttachment } from "../stores/chat-ui-store";
import { useModelStore } from "../stores/model-store";
import { forgetThisVisit, isThisVisit, markThisVisit } from "../stores/this-visit-queue";
import { MEDIA_PLACEHOLDER_WAIT_MS } from "./chat-action-shared";
import { ChatProvider, useChatActions, useChatIsStreaming } from "./chat-context";
import type { SendMessageOptions } from "./send-message";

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

const holder: { cancel?: () => Promise<void>; send?: (text: string, attachments?: PendingAttachment[], options?: SendMessageOptions) => Promise<unknown> } = {};

const Probe = () => {
    const { cancelStream, sendMessage } = useChatActions();
    const { isMediaRunStoppable, isStreaming } = useChatIsStreaming();

    useEffect(() => {
        holder.send = sendMessage;
        holder.cancel = cancelStream;
    }, [cancelStream, sendMessage]);

    return (
        <p data-stoppable={String(isMediaRunStoppable)} data-testid="state">
            {String(isStreaming)}
        </p>
    );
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

const placeholder = {
    id: "p1",
    parts: [{ providerMetadata: { neoreMedia: { numImages: 1, runBy: "u1" } }, text: "__IMAGE_GENERATING__", type: "text" }],
    role: "assistant",
    status: "pending",
};
const settled = {
    failed: { id: "p1", parts: [{ text: "*Image generation failed: boom*", type: "text" }], role: "assistant", status: "failed" },
    stopped: {
        id: "p1",
        parts: [{ providerMetadata: { neoreMedia: { stopped: true } }, text: "Stopped", type: "text" }],
        role: "assistant",
        status: "success",
    },
    success: { id: "p1", parts: [{ mediaType: "image/png", type: "file", url: "https://x.test/a.png" }], role: "assistant", status: "success" },
};

const streaming = (): string => screen.getByTestId("state").textContent ?? "";

/** A media send: `/v1/chat` makes the reply, `/v1/chat/media` queues it (the job's placeholder row comes later). */
const sendMediaRun = async () => {
    server.use(
        http.post("https://gateway.test/v1/chat", () =>
            HttpResponse.json({ contentType: "image", messageId: "m1", streamingConfig: { contentType: "image", model: "image-model" }, threadId: "thread-1" }),
        ),
        http.post("https://gateway.test/v1/chat/media", () => HttpResponse.json({ success: true })),
    );

    const view = render(tree());

    await act(async () => {
        useModelStore.setState({ threadModes: new Map([["thread-1", "image"]]) });
    });
    await act(async () => {
        await holder.send?.("draw a cat");
    });

    return view;
};

/** A text send: `/v1/chat` makes the reply and its stream; the live query of the test never shows it, so the send stays pending. */
const sendTextTurn = async () => {
    server.use(
        http.post("https://gateway.test/v1/chat", () =>
            HttpResponse.json({ contentType: "text", gatewayUrl: "https://gateway.test", messageId: "m2", streaming: true, threadId: "thread-1" }),
        ),
    );

    await act(async () => {
        useModelStore.setState({ threadModes: new Map([["thread-1", "text"]]) });
    });
    await act(async () => {
        await holder.send?.("hello");
    });
};

beforeEach(() => {
    harness.messages = [];
});

afterEach(() => {
    server.resetHandlers();
    vi.useRealTimers();
});

describe("a media run takes the tab-wide sender's permission back from what is queued in its chat", () => {
    beforeEach(() => {
        forgetThisVisit();
        markThisVisit("thread-1", "text-behind");
        markThisVisit("thread-2", "another-chats");
    });

    it("when the composer sends one in a media mode", async () => {
        await sendMediaRun();

        expect(isThisVisit("text-behind")).toBe(false);
        expect(isThisVisit("another-chats")).toBe(true);
    });

    it("when a gallery tile's run is sent", async () => {
        server.use(
            http.post("https://gateway.test/v1/chat", () =>
                HttpResponse.json({
                    contentType: "image",
                    messageId: "m1",
                    streamingConfig: { contentType: "image", model: "image-model" },
                    threadId: "thread-1",
                }),
            ),
            http.post("https://gateway.test/v1/chat/media", () => HttpResponse.json({ success: true })),
        );
        render(tree());
        await act(async () => {
            useModelStore.setState({ threadModes: new Map([["thread-1", "text"]]) });
        });
        await act(async () => {
            await holder.send?.("a red kite", undefined, {
                media: { imageSettings: { aspectRatio: "1:1" }, mode: "image", references: [], videoSettings: undefined },
            });
        });

        expect(isThisVisit("text-behind")).toBe(false);
        expect(isThisVisit("another-chats")).toBe(true);
    });

    it("leaves them alone for a text send", async () => {
        render(tree());
        await sendTextTurn();

        expect(isThisVisit("text-behind")).toBe(true);
    });
});

describe("a media run's pending state follows its placeholder row", () => {
    it("shows pending from the send, before the placeholder row exists", async () => {
        await sendMediaRun();

        expect(streaming()).toBe("true");
    });

    it("keeps showing pending while the placeholder is there, and offers Stop for the person's own run", async () => {
        const view = await sendMediaRun();

        harness.messages = [placeholder];
        view.rerender(tree());

        expect(streaming()).toBe("true");
        expect(screen.getByTestId("state").dataset.stoppable).toBe("true");
    });

    it.each(["failed", "success", "stopped"] as const)("ends pending when the placeholder settles as %s", async (outcome) => {
        const view = await sendMediaRun();

        harness.messages = [placeholder];
        view.rerender(tree());
        harness.messages = [settled[outcome]];
        view.rerender(tree());

        expect(streaming()).toBe("false");
        expect(screen.getByTestId("state").dataset.stoppable).toBe("false");
    });

    describe("a run that settles before this tab ever saw its pending row (the job failed in a second)", () => {
        const prompt = (id: string) => {
            return { id, parts: [{ text: "draw a cat", type: "text" }], role: "user", status: "success" };
        };
        const reply = (id: string, status: "failed" | "success", text = "done") => {
            return { id, parts: [{ text, type: "text" }], role: "assistant", status };
        };

        it.each([
            ["failed", reply("r1", "failed", "*Image generation failed: boom*")],
            ["success", { id: "r1", parts: [{ mediaType: "image/png", type: "file", url: "https://x.test/a.png" }], role: "assistant", status: "success" }],
            [
                "stopped",
                { ...reply("r1", "success", "Stopped"), parts: [{ providerMetadata: { neoreMedia: { stopped: true } }, text: "Stopped", type: "text" }] },
            ],
        ])("ends pending when the first row for the run's prompt is already %s", async (_name, row) => {
            const view = await sendMediaRun();

            expect(streaming()).toBe("true");

            harness.messages = [prompt("m1"), row];
            view.rerender(tree());

            expect(streaming()).toBe("false");
            expect(screen.getByTestId("state").dataset.stoppable).toBe("false");
        });

        it("is not ended by a settled reply of an OLDER prompt: only the run's own prompt counts", async () => {
            const view = await sendMediaRun();

            harness.messages = [prompt("m0"), reply("old", "success"), prompt("m1")];
            view.rerender(tree());

            expect(streaming()).toBe("true");

            harness.messages = [prompt("m0"), reply("old", "success"), prompt("m1"), reply("r1", "failed", "*failed*")];
            view.rerender(tree());

            expect(streaming()).toBe("false");
        });

        it("is not ended by a reply the prompt already had before the run was kicked off (a regenerate's earlier reply)", async () => {
            harness.messages = [prompt("m1"), reply("earlier", "success")];

            const view = await sendMediaRun();

            expect(streaming()).toBe("true");

            harness.messages = [prompt("m1"), reply("earlier", "success"), reply("r1", "failed", "*failed*")];
            view.rerender(tree());

            expect(streaming()).toBe("false");
        });
    });

    it("ends pending for a run whose job never made a placeholder, once the wait is over", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        await sendMediaRun();

        expect(streaming()).toBe("true");

        await act(async () => {
            vi.advanceTimersByTime(MEDIA_PLACEHOLDER_WAIT_MS + 1);
        });

        expect(streaming()).toBe("false");
    });

    it("offers no Stop for a placeholder that is not the person's own run, when this tab sent nothing", async () => {
        harness.messages = [
            { ...placeholder, parts: [{ providerMetadata: { neoreMedia: { runBy: "someone-else" } }, text: "__IMAGE_GENERATING__", type: "text" }] },
        ];
        render(tree());
        await act(async () => {
            useModelStore.setState({ threadModes: new Map([["thread-1", "image"]]) });
        });

        expect(screen.getByTestId("state").dataset.stoppable).toBe("false");
    });

    it("keeps a later text turn pending when an old media wait's deadline passes after Stop", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        await sendMediaRun();

        await act(async () => {
            await holder.cancel?.();
        });

        expect(streaming()).toBe("false");

        await act(async () => {
            vi.advanceTimersByTime(MEDIA_PLACEHOLDER_WAIT_MS - 1000);
        });
        await sendTextTurn();

        expect(streaming()).toBe("true");

        await act(async () => {
            vi.advanceTimersByTime(2000);
        });

        expect(streaming()).toBe("true");
    });

    it("keeps a text turn that replaced the media run pending when the media wait's deadline passes", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        await sendMediaRun();
        await act(async () => {
            vi.advanceTimersByTime(MEDIA_PLACEHOLDER_WAIT_MS - 1000);
        });
        await sendTextTurn();
        await act(async () => {
            vi.advanceTimersByTime(2000);
        });

        expect(streaming()).toBe("true");
    });

    it("does not end a later turn when a settled placeholder's wait was already cleared by Stop", async () => {
        const view = await sendMediaRun();

        harness.messages = [placeholder];
        view.rerender(tree());
        await act(async () => {
            await holder.cancel?.();
        });
        await sendTextTurn();
        harness.messages = [settled.stopped];
        view.rerender(tree());

        expect(streaming()).toBe("true");
    });
});

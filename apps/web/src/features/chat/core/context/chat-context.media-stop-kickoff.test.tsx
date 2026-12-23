// @vitest-environment jsdom

/**
 * A Stop pressed before `/chat/media` has taken the request. The server ignores a stop recorded before it took a run's request (a stop of an
 * older run must not stop a later one), so such a Stop was lost. While the kick-off is in flight Stop aborts the request (treated as
 * "never started": no error, no run) and keeps the press for THAT run in THAT chat, so a run that had landed after all is stopped when its
 * placeholder shows. Another chat, an older run, another prompt's run and a later turn are not touched.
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
    const { isMediaRunStoppable, isStreaming } = useChatIsStreaming();

    useEffect(() => {
        holder.send = sendMessage;
        holder.cancel = cancelStream;
        holder.error = error;
    }, [cancelStream, error, sendMessage]);

    return (
        <p data-stoppable={String(isMediaRunStoppable)} data-testid="state">
            {String(isStreaming)}
        </p>
    );
};

const client = new QueryClient();

/** A new element each time, so a rerender reaches the provider; the chat the provider is in is a parameter, as it survives a thread switch. */
const tree = (threadId = "thread-1") => (
    <QueryClientProvider client={client}>
        <ChatProvider jwtToken="token" model={"image-model" as never} threadId={threadId}>
            <Probe />
        </ChatProvider>
    </QueryClientProvider>
);

const placeholder = (runBy: string, id = "p1") => {
    return {
        id,
        parts: [{ providerMetadata: { neoreMedia: { numImages: 1, runBy } }, text: "__IMAGE_GENERATING__", type: "text" }],
        role: "assistant",
        status: "pending",
    };
};

/** A prompt the person sent: the kick-off names it (`messageId`), and its run's placeholder follows it in the thread. */
const prompt = (id: string) => {
    return { id, parts: [{ text: "draw", type: "text" }], role: "user", status: "success" };
};

const kickoff = vi.hoisted(() => {
    return { aborted: [] as string[], answers: [] as (() => void)[], promptIds: ["m1", "m2", "m3"], requests: [] as string[], served: 0 };
});

/** `/v1/chat` makes the reply (prompts m1, m2, ... in turn, in the chat the send named); `/v1/chat/media` answers only when the test says so. */
const routeGateway = () => {
    server.use(
        http.post("https://gateway.test/v1/chat", async ({ request }) => {
            const { threadId } = (await request.json()) as { threadId: string };
            const messageId = kickoff.promptIds[kickoff.served] ?? "m9";

            kickoff.served += 1;

            return HttpResponse.json({ contentType: "image", messageId, streamingConfig: { contentType: "image", model: "image-model" }, threadId });
        }),
        http.post(
            "https://gateway.test/v1/chat/media",
            async ({ request }) =>
                await new Promise<Response>((resolve) => {
                    void request
                        .clone()
                        .json()
                        .then((json: unknown) => {
                            const body = json as { messageId: string };

                            kickoff.requests.push(body.messageId);
                            request.signal.addEventListener("abort", () => {
                                kickoff.aborted.push(body.messageId);
                                resolve(HttpResponse.error());
                            });
                            kickoff.answers.push(() => {
                                resolve(HttpResponse.json({ success: true }));
                            });

                            return undefined;
                        });
                }),
        ),
    );
};

const setModes = async () => {
    await act(async () => {
        useModelStore.setState({
            threadModes: new Map([
                ["thread-1", "image"],
                ["thread-2", "image"],
            ]),
        });
    });
};

/** Sends a media run in the chat and waits for its kick-off to be in flight. */
const sendRun = async (requests: number) => {
    await act(async () => {
        await holder.send?.("draw a cat");
    });
    await waitFor(() => expect(kickoff.requests).toHaveLength(requests));
};

const startKickoff = async () => {
    routeGateway();

    const view = render(tree());

    await setModes();
    await sendRun(1);

    return view;
};

const stopCalls = () => calls.filter((call) => call.path === "chat.media_stop.stopMediaGeneration");

const cancel = async () => {
    await act(async () => {
        await holder.cancel?.();
    });
};

beforeEach(() => {
    calls.length = 0;
    harness.messages = [];
    kickoff.aborted = [];
    kickoff.answers = [];
    kickoff.requests = [];
    kickoff.served = 0;
});

afterEach(() => {
    server.resetHandlers();
});

describe("Stop while the media kick-off is in flight", () => {
    it("aborts the request, shows no error, and ends the pending state: the run never started", async () => {
        await startKickoff();

        expect(screen.getByTestId("state").textContent).toBe("true");

        await cancel();
        await waitFor(() => expect(kickoff.aborted).toEqual(["m1"]));

        expect(holder.error ?? null).toBeNull();
        expect(screen.getByTestId("state").textContent).toBe("false");
        // The usual stop is still asked for (a queued run of an earlier request), once.
        expect(stopCalls()).toHaveLength(1);
    });

    it("stops the run when its placeholder shows after all: the request had landed, and this stop is later than it", async () => {
        const view = await startKickoff();

        await cancel();
        await waitFor(() => expect(kickoff.aborted).toEqual(["m1"]));

        expect(stopCalls()).toHaveLength(1);

        harness.messages = [prompt("m1"), placeholder("u1")];
        view.rerender(tree());

        await waitFor(() => expect(stopCalls()).toHaveLength(2));

        // Once: later updates of the same row ask for nothing more.
        harness.messages = [prompt("m1"), { ...placeholder("u1") }];
        view.rerender(tree());

        expect(stopCalls()).toHaveLength(2);
    });

    it("does not stop a run that is not the person's own when one shows", async () => {
        const view = await startKickoff();

        await cancel();
        harness.messages = [prompt("m1"), placeholder("someone-else")];
        view.rerender(tree());

        expect(stopCalls()).toHaveLength(1);
    });

    it("leaves a later turn alone: its own run, for its own prompt, is not stopped by the earlier press", async () => {
        const view = await startKickoff();

        await cancel();
        await waitFor(() => expect(kickoff.aborted).toEqual(["m1"]));

        // The person sends again; that run's request is answered, and its placeholder shows after ITS prompt.
        await sendRun(2);
        await act(async () => {
            kickoff.answers[1]?.();
        });
        harness.messages = [prompt("m1"), prompt("m2"), placeholder("u1")];
        view.rerender(tree());

        expect(stopCalls()).toHaveLength(1);
    });

    it("(d) keeps the press when the person sends again at once: the first request, which had landed, is still stopped when its placeholder shows", async () => {
        const view = await startKickoff();

        await cancel();
        await sendRun(2);

        harness.messages = [prompt("m1"), placeholder("u1"), prompt("m2")];
        view.rerender(tree());

        await waitFor(() => expect(stopCalls()).toHaveLength(2));
    });

    it("(c) is not fired by an older run of the person's that is still pending: only the run for the prompt that was in flight counts", async () => {
        const view = await startKickoff();

        // An older prompt's run is pending beneath the new prompt.
        harness.messages = [prompt("old"), placeholder("u1", "old-run"), prompt("m1")];
        view.rerender(tree());
        await cancel();
        await waitFor(() => expect(kickoff.aborted).toEqual(["m1"]));

        harness.messages = [prompt("old"), { ...placeholder("u1", "old-run") }, prompt("m1")];
        view.rerender(tree());

        // The usual stop only: the older run is not what the press was waiting for.
        expect(stopCalls()).toHaveLength(1);

        // The new prompt's run lands late: that one is stopped.
        harness.messages = [prompt("old"), placeholder("u1", "old-run"), prompt("m1"), placeholder("u1", "new-run")];
        view.rerender(tree());

        await waitFor(() => expect(stopCalls()).toHaveLength(2));
    });
});

const stoppable = (): string => screen.getByTestId("state").dataset.stoppable ?? "";

describe("the composer's Stop while a media run is pending from this tab's side", () => {
    it("shows Stop from the send, while the kick-off request is still in flight and no server row exists", async () => {
        await startKickoff();

        expect(stoppable()).toBe("true");
    });

    it("takes the existing path when pressed: the held request is aborted and Send is back", async () => {
        await startKickoff();
        await cancel();
        await waitFor(() => expect(kickoff.aborted).toEqual(["m1"]));

        expect(stoppable()).toBe("false");
        expect(stopCalls()).toHaveLength(1);
    });

    it("still shows Stop once the request landed and the placeholder arrived, and stops the run", async () => {
        const view = await startKickoff();

        await act(async () => {
            kickoff.answers[0]?.();
        });
        harness.messages = [prompt("m1"), placeholder("u1")];
        view.rerender(tree());

        expect(stoppable()).toBe("true");

        await cancel();

        expect(kickoff.aborted).toEqual([]);
        expect(stopCalls()).toHaveLength(1);
    });

    it("shows Send when there is no kick-off and no placeholder", async () => {
        render(tree());
        await setModes();

        expect(stoppable()).toBe("false");
    });

    it("does not show Stop in another chat for a kick-off of the chat the person left", async () => {
        const view = await startKickoff();

        view.rerender(tree("thread-2"));
        await act(async () => {
            await Promise.resolve();
        });

        expect(stoppable()).toBe("false");
    });
});

describe("Stop in another chat", () => {
    it("(a) does not stop a run of the chat the person switched to when the pressed Stop was in the chat before", async () => {
        const view = await startKickoff();

        await cancel();
        await waitFor(() => expect(kickoff.aborted).toEqual(["m1"]));

        // Within the wait, the person opens another chat that has its own run pending.
        harness.messages = [prompt("other"), placeholder("u1", "other-run")];
        view.rerender(tree("thread-2"));
        harness.messages = [prompt("other"), { ...placeholder("u1", "other-run") }];
        view.rerender(tree("thread-2"));

        expect(stopCalls()).toHaveLength(1);
        expect(stopCalls().map((call) => (call.args as { threadId: string }).threadId)).toEqual(["thread-1"]);
    });

    it("(b) does not abort the kick-off of the chat the person left when they press Stop in the chat they are in", async () => {
        const view = await startKickoff();

        view.rerender(tree("thread-2"));
        await act(async () => {
            await Promise.resolve();
        });
        await cancel();

        expect(kickoff.aborted).toEqual([]);

        // Its request still lands as it would have.
        await act(async () => {
            kickoff.answers[0]?.();
        });

        expect(kickoff.aborted).toEqual([]);
    });
});

describe("Stop after the media kick-off was answered", () => {
    it("does not abort anything and stops the run the usual way", async () => {
        const view = await startKickoff();

        await act(async () => {
            kickoff.answers[0]?.();
        });
        await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("true"));
        harness.messages = [prompt("m1"), placeholder("u1")];
        view.rerender(tree());
        await cancel();

        expect(kickoff.aborted).toEqual([]);
        expect(stopCalls()).toHaveLength(1);
    });
});

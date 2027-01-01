// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { QueuedChatPrompt } from "@/features/chat/core/stores/prompt-queue-store";
import { clearPromptQueues, usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { useQueueEditStore } from "@/features/chat/core/stores/queue-edit-store";
import { isQueueRunnerMounted } from "@/features/chat/core/stores/queue-runner-registry";
import { EMPTY_PROMPT_QUEUE, restorePromptQueue, serializePromptQueue } from "@/features/chat/core/utils/prompt-queue";
import { clearSendStarting, isSendStarting, markSendStarting } from "@/features/chat/core/utils/send-in-flight";

import ComposerPromptQueue from "./composer-prompt-queue";

// The pointer sensor needs layout to pick a drop target, which jsdom has none of. The drop itself is the component's
// `onDragEnd`, so the mock keeps the real `DndContext` and records the handler it is given, to call with a drop.
const drag = vi.hoisted(() => {
    return { onDragEnd: undefined as undefined | ((event: { active: { id: string }; over: { id: string } | null }) => void) };
});

// Whose queue it is: signed in as one account throughout.
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-1" } } };
        },
    };
});

vi.mock("@dnd-kit/core", async (importOriginal) => {
    const original = await importOriginal<typeof import("@dnd-kit/core")>();

    return {
        ...original,
        DndContext: (props: Parameters<typeof original.DndContext>[0]) => {
            const { onDragEnd } = props;

            drag.onDragEnd = onDragEnd as typeof drag.onDragEnd;

            return <original.DndContext {...props} />;
        },
    };
});

const chat = vi.hoisted(() => {
    return {
        authenticated: true,
        error: undefined as Error | undefined,
        isStreaming: false,
        /** An own media run is still generating (its placeholder row is pending), which survives a reload. */
        mediaRun: false,
        // A mode save as the query cache sees it now; `saving` is the flag the last render read.
        liveSaving: false,
        model: "chat/model",
        ownerName: undefined as string | undefined,
        readAt: 0,
        saving: false,
        stream: undefined as Record<string, unknown> | undefined,
        sendMessage: vi.fn(),
        threadId: "thread-1",
        view: "online" as "offline" | "online" | "reconnecting",
    };
});
const withdrawSteer = vi.hoisted(() => vi.fn());
const MOVED_TO = /Moved to position/u;
const queryClient = vi.hoisted(() => {
    return { isMutating: () => (chat.saving || chat.liveSaving ? 1 : 0) };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: () => null,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skipToken"),
        useIsMutating: () => (chat.saving ? 1 : 0),
        useMutation: () => {
            return { mutateAsync: withdrawSteer };
        },
        useQuery: () => {
            return { data: chat.stream, dataUpdatedAt: chat.readAt };
        },
        useQueryClient: () => queryClient,
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const options = () => {
        return {
            mutationOptions: () => {
                return {};
            },
            queryOptions: () => {
                return {};
            },
        };
    };

    return {
        useLunoraAuth: () => {
            return { isAuthenticated: chat.authenticated };
        },
        useCRPC: () => {
            return {
                chat: {
                    steering: { withdrawSteer: options() },
                    streaming: { getActiveStreamForThread: options() },
                    teammate_steering: { withdrawHeldSteer: options() },
                },
            };
        },
    };
});
vi.mock("@/features/connection/hooks/use-connection", () => {
    return { useConnectionView: () => chat.view };
});
const toast = vi.hoisted(() => {
    return { showError: vi.fn(), showInfo: vi.fn() };
});

vi.mock("@/lib/toast", () => toast);
// Whether the thread takes a queued message's own picks now (false under Auto, a media mode, a bot or an agent).
const choice = vi.hoisted(() => {
    return { allowed: true, failed: false, pending: false };
});

vi.mock("./use-queued-model-choice", () => {
    return {
        default: () => choice.allowed && !choice.pending && !choice.failed,
        useQueuedModelChoiceState: () => {
            if (choice.pending) {
                return "pending";
            }

            if (choice.failed) {
                return "failed";
            }

            return choice.allowed ? "yes" : "no";
        },
    };
});
// The real pickers need the model list and the session; the chip only hands them the draft's picks and takes their changes.
vi.mock("./message-author", () => {
    return { useChatOwnerName: () => chat.ownerName };
});
vi.mock("./queue-chip-options", () => {
    return {
        default: ({
            model,
            onChange,
            searchMode,
        }: {
            model?: string;
            onChange: (overrides: { model?: string; searchMode?: "academic" | "web" }) => void;
            searchMode?: string;
        }) => (
            <div>
                <span data-testid="picked">{`${model ?? "no model"} / ${searchMode ?? "no mode"}`}</span>
                <button
                    onClick={() => {
                        onChange({ model: "other/model", searchMode: "academic" });
                    }}
                    type="button"
                >
                    Pick other
                </button>
            </div>
        ),
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatActions: () => {
            return { sendMessage: chat.sendMessage };
        },
        useChatError: () => {
            return { error: chat.error };
        },
        useChatIsStreaming: () => {
            return { isMediaRunStoppable: chat.mediaRun, isStreaming: chat.isStreaming };
        },
        useChatThread: () => {
            return { model: chat.model, threadId: chat.threadId };
        },
    };
});

/** Lets what a click started settle, rather than polling for its effect. */
const drain = async () => {
    await act(async () => {
        await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
        });
    });
};

const nextFrame = async () => {
    await act(async () => {
        await new Promise<void>((resolve) => {
            globalThis.requestAnimationFrame(() => {
                resolve();
            });
        });
    });
};

describe("composer prompt queue", () => {
    beforeEach(() => {
        // jsdom has none, and the drag-and-drop context observes sizes with it.
        vi.stubGlobal(
            "ResizeObserver",
            // A constructor mock must be a `function`, not an arrow.
            // eslint-disable-next-line prefer-arrow-callback
            vi.fn(function ResizeObserverStub() {
                return { disconnect: vi.fn(), observe: vi.fn(), unobserve: vi.fn() };
            }),
        );
        chat.authenticated = true;
        chat.threadId = "thread-1";
        choice.allowed = true;
        choice.pending = false;
        choice.failed = false;
        choice.failed = false;
        sessionStorage.clear();
        chat.error = new Error("the reply failed");
        chat.isStreaming = false;
        chat.mediaRun = false;
        chat.liveSaving = false;
        chat.saving = false;
        chat.sendMessage.mockReset();
        // The real send answers with its outcome, and the runner reads it.
        chat.sendMessage.mockResolvedValue({ refused: false, started: true });
        chat.view = "online";
        chat.stream = undefined;
        chat.ownerName = undefined;
        withdrawSteer.mockReset();
        toast.showInfo.mockReset();
        toast.showError.mockReset();
        usePromptQueueStore.setState({ offlineHolds: {}, queues: {} });
        useQueueEditStore.setState({ editing: {}, failedSave: {}, held: {} });

        // A test that failed midway can leave a send marked as starting in the thread.
        while (isSendStarting(chat.threadId)) {
            clearSendStarting(chat.threadId);
        }

        // Marks the thread as hydrated, so the (empty) stored queue is not read over ours.
        usePromptQueueStore.getState().hydrate(chat.threadId);
    });

    it("restores a stored queue only once Lunora confirms the session, never in the optimistic layout before it", () => {
        chat.authenticated = false;
        chat.threadId = "thread-stored";
        sessionStorage.setItem(
            "neore:prompt-queue:thread-stored",
            serializePromptQueue({ ...EMPTY_PROMPT_QUEUE, items: [{ attachments: [], id: "q1", text: "an ended session's prompt" }] }) ?? "",
        );

        const { rerender } = render(<ComposerPromptQueue />);

        expect(screen.queryByText("an ended session's prompt")).toBeNull();

        chat.authenticated = true;
        rerender(<ComposerPromptQueue />);

        expect(screen.getByText("an ended session's prompt")).toBeTruthy();
    });

    it("holds a queued prompt while another send in the thread has begun, and sends it once that send ends without a reply", async () => {
        chat.error = undefined;
        markSendStarting(chat.threadId);

        try {
            render(<ComposerPromptQueue />);
            // A prompt queued now would go at once, the thread being idle.
            act(() => {
                usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "queued" });
            });
            await nextFrame();
            await nextFrame();

            expect(chat.sendMessage).not.toHaveBeenCalled();
        } finally {
            // The send that held it ends, refused before any reply streamed: no streaming -> idle transition follows.
            act(() => {
                clearSendStarting(chat.threadId);
            });
        }

        await nextFrame();
        await nextFrame();

        expect(chat.sendMessage).toHaveBeenCalledWith("queued", [], { clientMessageId: expect.any(String), keepWhenInProgress: true, draftFrom: undefined });
    });

    it("sends a queued message under its queue id, so a send whose answer was lost and goes again is the same message", async () => {
        chat.error = undefined;
        render(<ComposerPromptQueue />);
        act(() => {
            usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], id: "queued-lost-answer", text: "queued" });
        });

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("queued", [], {
                clientMessageId: "queued-lost-answer",
                draftFrom: undefined,
                keepWhenInProgress: true,
            }),
        );
    });

    it("puts a message back, paused, under its id when its send is answered as still being taken in, and says why", async () => {
        chat.error = undefined;
        chat.sendMessage.mockResolvedValue({ inProgress: true, refused: false, started: false });
        render(<ComposerPromptQueue />);
        act(() => {
            usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], id: "queued-lost-answer", text: "queued" });
        });

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith(
                "queued",
                [],
                expect.objectContaining({ clientMessageId: "queued-lost-answer", keepWhenInProgress: true }),
            ),
        );
        await waitFor(() => expect(usePromptQueueStore.getState().queues[chat.threadId]?.paused).toBe(true));

        expect(usePromptQueueStore.getState().queues[chat.threadId]?.items.map((item) => item.id)).toEqual(["queued-lost-answer"]);
        expect(toast.showInfo).toHaveBeenCalledWith(expect.stringContaining("still being sent"), expect.anything());
    });

    it("sends a queued draft with its own not-typed mark, and leaves the next draft's mark in the composer", async () => {
        chat.error = undefined;
        useChatUIStore.getState().setComposerText("my next draft");
        useChatUIStore.getState().setComposerDraftFrom("promptLink");
        // The real send clears the composer before its first await.
        chat.sendMessage.mockImplementationOnce(async () => {
            useChatUIStore.getState().clearComposer();

            return { refused: false, started: true };
        });

        try {
            render(<ComposerPromptQueue />);
            act(() => {
                usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], draftFrom: "sharedPrompt", text: "queued" });
            });

            await waitFor(() =>
                expect(chat.sendMessage).toHaveBeenCalledWith("queued", [], {
                    clientMessageId: expect.any(String),
                    keepWhenInProgress: true,
                    draftFrom: "sharedPrompt",
                }),
            );
            expect(useChatUIStore.getState()).toMatchObject({ composerDraftFrom: "promptLink", composerText: "my next draft" });
        } finally {
            useChatUIStore.getState().clearComposer();
        }
    });

    describe("a media run queued from a gallery tile's dialog", () => {
        const media = {
            imageSettings: { aspectRatio: "16:9" as const, seed: 7 },
            model: "tile/model",
            references: [{ id: "msg:r2:0", mimeType: "image/png", url: "https://x.test/b.png" }],
            mode: "image" as const,
            videoSettings: undefined,
        };

        it("is sent when the reply ends with the settings it was queued with, not the composer's now, and leaves the composer alone", async () => {
            chat.error = undefined;
            chat.isStreaming = true;
            chat.sendMessage.mockResolvedValue({ refused: false, started: true });
            useChatUIStore.getState().setComposerText("my next draft");
            useChatUIStore.setState({ attachedReferences: [{ id: "file:f9", mimeType: "image/png", url: "https://x.test/f9.png" }] });

            try {
                const view = render(<ComposerPromptQueue />);

                act(() => {
                    usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], draftFrom: "galleryPrompt", media, text: "a lighthouse" });
                });
                await nextFrame();

                expect(chat.sendMessage).not.toHaveBeenCalled();

                // The reply ends: the queue sends its head, as for any queued message.
                chat.isStreaming = false;
                view.rerender(<ComposerPromptQueue />);

                await waitFor(() => expect(chat.sendMessage).toHaveBeenCalledOnce());

                expect(chat.sendMessage).toHaveBeenCalledWith("a lighthouse", undefined, { draftFrom: "galleryPrompt", media });
                // The composer's own draft and ticked references are what they were: the run read neither.
                expect(useChatUIStore.getState().composerText).toBe("my next draft");
                expect(useChatUIStore.getState().attachedReferences.map((reference) => reference.id)).toEqual(["file:f9"]);
            } finally {
                useChatUIStore.getState().clearComposer();
                useChatUIStore.setState({ attachedReferences: [] });
            }
        });

        it("waits for an own media run that is still generating (its pending row, after a reload) as for a streaming reply, then sends", async () => {
            chat.error = undefined;
            chat.mediaRun = true;
            chat.sendMessage.mockResolvedValue({ refused: false, started: true });

            const view = render(<ComposerPromptQueue />);

            act(() => {
                usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], media, text: "a lighthouse" });
            });
            await nextFrame();

            expect(chat.sendMessage).not.toHaveBeenCalled();

            chat.mediaRun = false;
            view.rerender(<ComposerPromptQueue />);

            await waitFor(() => expect(chat.sendMessage).toHaveBeenCalledOnce());
        });

        it("puts a run that did not start back at the head with what it was configured with, pauses the queue behind it, and tells why", async () => {
            chat.error = undefined;
            chat.sendMessage.mockResolvedValueOnce({ failure: "A reference image is no longer available.", refused: false, started: false });

            render(<ComposerPromptQueue />);
            act(() => {
                usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], draftFrom: "galleryPrompt", media, text: "a lighthouse" });
                usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "plain next" });
            });

            await waitFor(() => expect(toast.showError).toHaveBeenCalledWith("A reference image is no longer available."));

            const queue = usePromptQueueStore.getState().queues[chat.threadId];

            expect(queue?.paused).toBe(true);
            expect(queue?.items.map((item) => item.text)).toEqual(["a lighthouse", "plain next"]);
            expect(queue?.items[0]).toMatchObject({ draftFrom: "galleryPrompt", media });
            // Nothing behind it ran ahead.
            expect(chat.sendMessage).toHaveBeenCalledOnce();
        });

        it("keeps a transient failure (the prompt check unavailable) retryable: Send next sends the same run again", async () => {
            const user = userEvent.setup();

            chat.error = undefined;
            chat.sendMessage
                .mockResolvedValueOnce({ failure: "We could not check your prompt right now.", refused: false, started: false })
                .mockResolvedValueOnce({ refused: false, started: true });

            render(<ComposerPromptQueue />);
            act(() => {
                usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], media, text: "a lighthouse" });
            });
            await waitFor(() => expect(usePromptQueueStore.getState().queues[chat.threadId]?.paused).toBe(true));

            await user.click(screen.getByRole("button", { name: "Send next" }));

            await waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(2));
            expect(chat.sendMessage.mock.calls[1]).toEqual(["a lighthouse", undefined, { draftFrom: undefined, media }]);
        });

        it("is mirrored to the browser's storage with its overrides, and comes back after a reload as it was, paused", () => {
            const state = {
                ...EMPTY_PROMPT_QUEUE,
                items: [
                    { attachments: [], id: "q1", media, text: "a lighthouse" },
                    { attachments: [], id: "q2", text: "plain" },
                ],
            };
            const restored = restorePromptQueue(serializePromptQueue(state));

            expect(restored?.paused).toBe(true);
            expect(restored?.items.map((item) => item.id)).toEqual(["q1", "q2"]);
            expect(restored?.items[0]?.media).toEqual(media);
        });

        it("drops a stored run whose overrides cannot be read, rather than send it as the composer is", () => {
            const bad = [
                { ...media, mode: "text" },
                { ...media, references: [{ id: "msg:a:0" }] },
                { ...media, imageSettings: undefined },
                { ...media, model: 5 },
            ];

            for (const entry of bad) {
                const raw = JSON.stringify({
                    format: 2,
                    items: [
                        { droppedAttachments: 0, id: "q1", media: entry, text: "a lighthouse" },
                        { droppedAttachments: 0, id: "q2", text: "plain" },
                    ],
                });

                expect(restorePromptQueue(raw)?.items.map((item) => item.id)).toEqual(["q2"]);
            }
        });
    });

    it("is the chat's one sender while it is mounted, and hands the chat to the tab-wide sender when it unmounts", () => {
        expect(isQueueRunnerMounted(chat.threadId)).toBe(false);

        const { unmount } = render(<ComposerPromptQueue />);

        expect(isQueueRunnerMounted(chat.threadId)).toBe(true);

        unmount();

        expect(isQueueRunnerMounted(chat.threadId)).toBe(false);
    });

    it("leaves an old queue put when another thread's send ends", async () => {
        chat.error = undefined;
        // Queued before this thread showed: coming back to it never sends by surprise.
        usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "queued" });
        render(<ComposerPromptQueue />);

        markSendStarting("another-thread");
        act(() => {
            clearSendStarting("another-thread");
        });
        await nextFrame();
        await nextFrame();

        expect(chat.sendMessage).not.toHaveBeenCalled();
    });

    it("leaves an old queue put when a send of its own thread ends that it never waited for", async () => {
        chat.error = undefined;
        usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "queued" });
        render(<ComposerPromptQueue />);

        markSendStarting(chat.threadId);
        act(() => {
            clearSendStarting(chat.threadId);
        });
        await nextFrame();
        await nextFrame();

        expect(chat.sendMessage).not.toHaveBeenCalled();
    });

    it("pauses the queue behind a composer send refused for banned words, though its brief reply state ends cleanly", async () => {
        chat.error = undefined;
        markSendStarting(chat.threadId);
        // The send began its reply state before the gateway answered.
        chat.isStreaming = true;

        const view = render(<ComposerPromptQueue />);

        // Queued behind it while it is out.
        act(() => {
            usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "queued" });
        });
        // Refused: the text goes back to the composer, and the reply state ends without an error.
        act(() => {
            clearSendStarting(chat.threadId, { refused: true });
        });
        chat.isStreaming = false;
        view.rerender(<ComposerPromptQueue />);
        await nextFrame();
        await nextFrame();

        expect(chat.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.paused).toBe(true);
    });

    it("pauses the queue when its own first prompt is refused for banned words, so the second does not go at once", async () => {
        chat.error = undefined;
        // The queue's send begins its reply state, then is refused.
        chat.sendMessage.mockImplementation(async () => {
            markSendStarting(chat.threadId);
            chat.isStreaming = true;

            return { refused: false, started: true };
        });
        usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "first" });

        const view = render(<ComposerPromptQueue />);

        act(() => {
            usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "second" });
        });
        await waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(1));
        view.rerender(<ComposerPromptQueue />);
        await nextFrame();

        act(() => {
            clearSendStarting(chat.threadId, { refused: true });
        });
        chat.isStreaming = false;
        view.rerender(<ComposerPromptQueue />);
        await nextFrame();
        await nextFrame();

        expect(chat.sendMessage).toHaveBeenCalledTimes(1);
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.paused).toBe(true);
    });

    it("holds a queued prompt while the thread's mode is saving, and sends it once the save has ended", async () => {
        chat.error = undefined;
        chat.saving = true;
        usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "queued" });

        const view = render(<ComposerPromptQueue />);

        // A prompt the queue would send now must wait: it would run under the mode being replaced.
        await act(async () => {
            await Promise.resolve();
        });
        expect(chat.sendMessage).not.toHaveBeenCalled();

        chat.saving = false;
        view.rerender(<ComposerPromptQueue />);

        await waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(1));
    });

    it("holds a queued prompt while the browser is offline, and sends it once the network is back", async () => {
        chat.error = undefined;
        chat.isStreaming = true;
        chat.view = "offline";
        usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "queued" });

        const view = render(<ComposerPromptQueue />);

        chat.isStreaming = false;
        view.rerender(<ComposerPromptQueue />);
        await act(async () => {
            await Promise.resolve();
        });
        expect(chat.sendMessage).not.toHaveBeenCalled();

        // Only the live socket is down: messages go over HTTP, so the held prompt goes.
        chat.view = "reconnecting";
        view.rerender(<ComposerPromptQueue />);

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("queued", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
            }),
        );
    });

    it("sends a Send next clicked offline once the network is back, though a steer withdrawal still held the queue then", async () => {
        const user = userEvent.setup();

        chat.error = undefined;

        let finish: (value: { outcome: "withdrawn" }) => void = () => {};

        // The lib target has no `Promise.withResolvers` yet.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const promise = new Promise<{ outcome: "withdrawn" }>((resolve: (value: PromiseLike<{ outcome: "withdrawn" }> | { outcome: "withdrawn" }) => void) => {
            finish = resolve;
        });

        withdrawSteer.mockReturnValue(promise);

        const view = render(<ComposerPromptQueue />);

        await act(async () => {
            const { enqueue } = usePromptQueueStore.getState();

            enqueue(chat.threadId, { attachments: [], steer: { id: "steer-1", streamId: "stream-1" }, text: "steered" });
            enqueue(chat.threadId, { attachments: [], text: "queued" });
        });
        expect(withdrawSteer).toHaveBeenCalledTimes(1);

        chat.view = "offline";
        view.rerender(<ComposerPromptQueue />);
        await user.click(screen.getByRole("button", { name: "Send next" }));
        expect(toast.showInfo).toHaveBeenCalledWith(expect.stringContaining("You are offline"), { id: "composer-offline-send" });

        // Back online while the withdrawal still holds the queue: the held send waits for it, it is not dropped.
        chat.view = "online";
        view.rerender(<ComposerPromptQueue />);

        await act(async () => {
            finish({ outcome: "withdrawn" });
        });

        // The withdrawn steer goes; the held Send next waits for its reply, so two turns never run at once.
        await waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(1));
        expect(chat.sendMessage).toHaveBeenLastCalledWith("steered", [], {
            clientMessageId: expect.any(String),
            keepWhenInProgress: true,
            draftFrom: undefined,
        });

        chat.isStreaming = true;
        view.rerender(<ComposerPromptQueue />);
        expect(chat.sendMessage).toHaveBeenCalledTimes(1);

        chat.isStreaming = false;
        view.rerender(<ComposerPromptQueue />);

        await waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(2));
        expect(chat.sendMessage).toHaveBeenLastCalledWith("queued", [], {
            clientMessageId: expect.any(String),
            keepWhenInProgress: true,
            draftFrom: undefined,
        });
    });

    it("keeps a prompt when the network goes during its steer withdrawal, and sends it once it is back", async () => {
        chat.error = undefined;

        let finish: (value: { outcome: "withdrawn" }) => void = () => {};

        // The lib target has no `Promise.withResolvers` yet.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const promise = new Promise<{ outcome: "withdrawn" }>((resolve: (value: PromiseLike<{ outcome: "withdrawn" }> | { outcome: "withdrawn" }) => void) => {
            finish = resolve;
        });

        withdrawSteer.mockReturnValue(promise);

        const view = render(<ComposerPromptQueue />);

        await act(async () => {
            usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], steer: { id: "steer-1", streamId: "stream-1" }, text: "steered" });
        });

        chat.view = "offline";
        view.rerender(<ComposerPromptQueue />);

        await act(async () => {
            finish({ outcome: "withdrawn" });
        });

        expect(chat.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.items.map((item: QueuedChatPrompt) => item.text)).toStrictEqual(["steered"]);

        chat.view = "online";
        view.rerender(<ComposerPromptQueue />);

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("steered", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
            }),
        );
    });

    it("keeps a Send next asked for offline while a reply streams on reconnect, and sends it when that reply ends, even in an error", async () => {
        const user = userEvent.setup();

        chat.error = undefined;
        chat.view = "offline";
        usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "queued" });

        const view = render(<ComposerPromptQueue />);

        await user.click(screen.getByRole("button", { name: "Send next" }));

        // A reply is streaming when the network comes back: the request is kept for its end, not dropped.
        chat.isStreaming = true;
        view.rerender(<ComposerPromptQueue />);
        chat.view = "online";
        view.rerender(<ComposerPromptQueue />);
        await act(async () => {
            await Promise.resolve();
        });
        expect(chat.sendMessage).not.toHaveBeenCalled();

        chat.error = new Error("the reply failed");
        chat.isStreaming = false;
        view.rerender(<ComposerPromptQueue />);

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("queued", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
            }),
        );
    });

    it("does not send a held Send next into a queue paused since, when the reply ends", async () => {
        const user = userEvent.setup();

        chat.error = undefined;
        chat.view = "offline";
        usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "queued" });

        const view = render(<ComposerPromptQueue />);

        await user.click(screen.getByRole("button", { name: "Send next" }));
        chat.isStreaming = true;
        view.rerender(<ComposerPromptQueue />);
        chat.view = "online";
        view.rerender(<ComposerPromptQueue />);

        await act(async () => {
            usePromptQueueStore.getState().setPaused(chat.threadId, true);
        });

        chat.isStreaming = false;
        view.rerender(<ComposerPromptQueue />);
        await act(async () => {
            await Promise.resolve();
        });

        expect(chat.sendMessage).not.toHaveBeenCalled();
    });

    it("sends a prompt held offline when its thread's composer mounts again online", async () => {
        const user = userEvent.setup();

        chat.error = undefined;
        chat.view = "offline";
        usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "queued" });

        const view = render(<ComposerPromptQueue />);

        await user.click(screen.getByRole("button", { name: "Send next" }));
        view.unmount();
        expect(chat.sendMessage).not.toHaveBeenCalled();

        chat.view = "online";
        render(<ComposerPromptQueue />);

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("queued", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
            }),
        );
    });

    it("keeps a prompt when the queue is paused (Stop) while its steer withdrawal settles", async () => {
        chat.error = undefined;

        let finish: (value: { outcome: "withdrawn" }) => void = () => {};

        // The lib target has no `Promise.withResolvers` yet.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const promise = new Promise<{ outcome: "withdrawn" }>((resolve) => {
            finish = resolve;
        });

        withdrawSteer.mockReturnValue(promise);
        render(<ComposerPromptQueue />);

        await act(async () => {
            usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], steer: { id: "steer-1", streamId: "stream-1" }, text: "steered" });
        });
        expect(withdrawSteer).toHaveBeenCalledTimes(1);

        // Stop pauses the queue while the withdrawal is still out.
        act(() => {
            usePromptQueueStore.getState().setPaused(chat.threadId, true);
        });

        await act(async () => {
            finish({ outcome: "withdrawn" });
        });
        await nextFrame();

        expect(chat.sendMessage).not.toHaveBeenCalled();
    });

    it("holds a prompt when a mode save begins after the last render, while a steer withdrawal settles", async () => {
        chat.error = undefined;

        let finish: (value: { outcome: "withdrawn" }) => void = () => {};

        // The lib target has no `Promise.withResolvers` yet.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const promise = new Promise<{ outcome: "withdrawn" }>((resolve) => {
            finish = resolve;
        });

        withdrawSteer.mockReturnValue(promise);

        const view = render(<ComposerPromptQueue />);

        // Enqueued after mount, so the queue sends it: the steer's withdrawal is the await the save races.
        await act(async () => {
            usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], steer: { id: "steer-1", streamId: "stream-1" }, text: "steered" });
        });
        expect(withdrawSteer).toHaveBeenCalledTimes(1);

        // The save starts, but no render has seen it yet: the rendered flag still reads idle.
        chat.liveSaving = true;

        await act(async () => {
            finish({ outcome: "withdrawn" });
        });

        expect(chat.sendMessage).not.toHaveBeenCalled();

        // The save ends: the held prompt goes out, the steered one first.
        chat.liveSaving = false;
        chat.saving = true;
        view.rerender(<ComposerPromptQueue />);
        chat.saving = false;
        view.rerender(<ComposerPromptQueue />);

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("steered", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
            }),
        );
    });

    it("sends on Send next clicked while a chip removal settles, though the reply ended in an error", async () => {
        const user = userEvent.setup();

        let finish: (value: { outcome: "withdrawn" }) => void = () => {};

        // The lib target has no `Promise.withResolvers` yet.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const promise = new Promise<{ outcome: "withdrawn" }>((resolve) => {
            finish = resolve;
        });

        withdrawSteer.mockReturnValue(promise);

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], steer: { id: "steer-1", streamId: "stream-1" }, text: "steered" });
        enqueue(chat.threadId, { attachments: [], text: "queued" });
        setPaused(chat.threadId, true);

        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Remove queued message 1"));
        await user.click(screen.getByRole("button", { name: "Send next" }));
        expect(chat.sendMessage).not.toHaveBeenCalled();

        await act(async () => {
            finish({ outcome: "withdrawn" });
        });

        expect(chat.sendMessage).toHaveBeenCalledTimes(1);
        expect(chat.sendMessage).toHaveBeenCalledWith("queued", [], { clientMessageId: expect.any(String), keepWhenInProgress: true, draftFrom: undefined });
    });

    it("does not repeat a move's announcement in a later queue of the same thread", async () => {
        const user = userEvent.setup();

        const { enqueue, remove, setPaused } = usePromptQueueStore.getState();

        for (const text of ["one", "two"]) {
            enqueue(chat.threadId, { attachments: [], text });
        }

        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);
        await user.click(screen.getByLabelText("Move queued message 2 up"));
        await nextFrame();
        expect(screen.getByText("Moved to position 1")).toBeTruthy();

        // The queue empties, then a new message arrives in the same thread: the old move is not read out again.
        const queued = usePromptQueueStore.getState().queues[chat.threadId]?.items ?? [];

        for (const item of queued) {
            remove(chat.threadId, item.id);
        }

        await nextFrame();
        enqueue(chat.threadId, { attachments: [], text: "three" });

        expect(screen.queryByText("Moved to position 1")).toBeNull();
    });

    it("does not read a move's announcement again when the person returns to its thread", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        for (const threadId of ["thread-1", "thread-2"]) {
            for (const text of ["one", "two"]) {
                enqueue(threadId, { attachments: [], text });
            }

            setPaused(threadId, true);
        }

        const { rerender } = render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Move queued message 2 up"));
        await nextFrame();
        expect(screen.getByText("Moved to position 1")).toBeTruthy();

        // Another thread with its own queue is shown, then the first thread again: the old move is not read out again.
        chat.threadId = "thread-2";
        rerender(<ComposerPromptQueue />);
        chat.threadId = "thread-1";
        rerender(<ComposerPromptQueue />);

        expect(screen.queryByText("Moved to position 1")).toBeNull();
    });

    it("keeps keyboard focus on the moved message's button, so the next move needs no mouse", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        for (const text of ["one", "two", "three"]) {
            enqueue(chat.threadId, { attachments: [], text });
        }

        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        // Focus, then activate it as a keyboard user would: the chip moves in the DOM, and focus must follow it.
        const up = screen.getByLabelText("Move queued message 3 up");

        act(() => up.focus());
        await user.click(up);

        // Focus has no Testing Library query: the active element is the only way to read where focus landed.
        // eslint-disable-next-line testing-library/no-node-access
        expect(document.activeElement).toBe(screen.getByLabelText("Move queued message 2 up"));
    });

    it("moves a queued message up and down with its buttons, and sends the moved one first", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        for (const text of ["one", "two", "three"]) {
            enqueue(chat.threadId, { attachments: [], text });
        }

        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        expect((screen.getByLabelText("Move queued message 1 up") as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByLabelText("Move queued message 3 down") as HTMLButtonElement).disabled).toBe(true);

        await user.click(screen.getByLabelText("Move queued message 3 up"));
        await user.click(screen.getByLabelText("Move queued message 2 up"));

        const order = () => usePromptQueueStore.getState().queues[chat.threadId]?.items.map((item) => item.text);

        expect(order()).toEqual(["three", "one", "two"]);

        await user.click(screen.getByRole("button", { name: "Send next" }));
        await vi.waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("three", [], { clientMessageId: expect.any(String), keepWhenInProgress: true, draftFrom: undefined }),
        );
    });

    it("edits a queued message in place, keeps its place, and leaves it unchanged on Escape or an empty text", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        for (const text of ["one", "two", "three"]) {
            enqueue(chat.threadId, { attachments: [], text });
        }

        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        const texts = () => usePromptQueueStore.getState().queues[chat.threadId]?.items.map((item) => item.text);

        await user.click(screen.getByLabelText("Edit queued message 2"));
        await user.clear(screen.getByLabelText("Edit queued message 2"));
        await user.type(screen.getByLabelText("Edit queued message 2"), "two, edited");
        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(texts()).toEqual(["one", "two, edited", "three"]);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        await user.clear(screen.getByLabelText("Edit queued message 1"));
        await user.type(screen.getByLabelText("Edit queued message 1"), "dropped");
        act(() => {
            screen.getByLabelText("Edit queued message 1").focus();
        });
        await user.keyboard("{Escape}");

        expect(texts()).toEqual(["one", "two, edited", "three"]);

        await user.click(screen.getByLabelText("Edit queued message 3"));
        fireEvent.change(screen.getByLabelText("Edit queued message 3"), { target: { value: " ".repeat(3) } });

        expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);

        await user.click(screen.getByRole("button", { name: "Cancel" }));

        expect(texts()).toEqual(["one", "two, edited", "three"]);
    });

    it("refuses to save a queued message edited into /fork: it says why and the editor stays open with the typed text", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        await user.clear(screen.getByLabelText("Edit queued message 1"));
        await user.type(screen.getByLabelText("Edit queued message 1"), "/fork");
        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(toast.showInfo).toHaveBeenCalledWith("/fork cannot be queued. Remove it from the message to save your edit.", expect.anything());
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.items.map((item) => item.text)).toEqual(["one"]);
        expect((screen.getByLabelText("Edit queued message 1") as HTMLTextAreaElement).value).toBe("/fork");
    });

    it("refuses a queued message edited into /fork behind invisible characters, which are cleaned when it is saved", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        await user.clear(screen.getByLabelText("Edit queued message 1"));
        await user.type(screen.getByLabelText("Edit queued message 1"), "​/fork");
        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(toast.showInfo).toHaveBeenCalledWith("/fork cannot be queued. Remove it from the message to save your edit.", expect.anything());
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.items.map((item) => item.text)).toEqual(["one"]);
        expect((screen.getByLabelText("Edit queued message 1") as HTMLTextAreaElement).value).toBe("\u{200B}/fork");
    });

    it("saves a model and search mode picked in the editor, sends them with that message, and drops them on Cancel", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        enqueue(chat.threadId, { attachments: [], text: "two" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        const items = () => usePromptQueueStore.getState().queues[chat.threadId]?.items ?? [];

        // Cancel: the picks go with the draft.
        await user.click(screen.getByLabelText("Edit queued message 2"));
        await user.click(screen.getByRole("button", { name: "Pick other" }));
        expect(screen.getByTestId("picked").textContent).toBe("other/model / academic");
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        expect(items().map((item) => item.model)).toEqual([undefined, undefined]);

        // Save with the text unchanged: the message is saved, as a new one in the same place.
        const before = items()[0]?.id;

        await user.click(screen.getByLabelText("Edit queued message 1"));
        expect(screen.getByTestId("picked").textContent).toBe("no model / no mode");
        await user.click(screen.getByRole("button", { name: "Pick other" }));
        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(items().map((item) => item.text)).toEqual(["one", "two"]);
        expect(items()[0]).toMatchObject({ model: "other/model", searchMode: "academic" });
        expect(items()[0]?.id).not.toBe(before);
        expect(items()[1]).not.toHaveProperty("model");

        // Opened again, the editor starts from the saved picks.
        await user.click(screen.getByLabelText("Edit queued message 1"));
        expect(screen.getByTestId("picked").textContent).toBe("other/model / academic");
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        await user.click(screen.getByRole("button", { name: "Send next" }));
        await vi.waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("one", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
                model: "other/model",
                searchMode: "academic",
            }),
        );
    });

    it("sends a saved model and search mode under the composer's own rules once Auto or a media mode is on", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        // Saved while the thread still took picks.
        await user.click(screen.getByLabelText("Edit queued message 1"));
        await user.click(screen.getByRole("button", { name: "Pick other" }));
        await user.click(screen.getByRole("button", { name: "Save" }));
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.items[0]).toMatchObject({ model: "other/model", searchMode: "academic" });

        // Auto (or image mode) came on while the queue was paused: the pick is not sent, and the message still goes.
        choice.allowed = false;
        await user.click(screen.getByRole("button", { name: "Send next" }));
        await vi.waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("one", [], { clientMessageId: expect.any(String), keepWhenInProgress: true, draftFrom: undefined }),
        );
    });

    it("sends a message saved on a model that cannot call tools in Chat, whatever search mode was saved with it", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], model: "kimi-k2-instruct", searchMode: "web", text: "one" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);
        await user.click(screen.getByRole("button", { name: "Send next" }));

        await vi.waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("one", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
                model: "kimi-k2-instruct",
                searchMode: "chat",
            }),
        );
    });

    it("sends a saved search mode in Chat when the chat's own model, which the message follows, cannot call tools", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        chat.model = "kimi-k2-instruct";
        enqueue(chat.threadId, { attachments: [], searchMode: "web", text: "one" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);
        await user.click(screen.getByRole("button", { name: "Send next" }));

        await vi.waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("one", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
                searchMode: "chat",
            }),
        );
        chat.model = "chat/model";
    });

    it("keeps a message with saved picks queued while the custom endpoint list has not answered, and replays that send once it has", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        choice.pending = true;
        enqueue(chat.threadId, { attachments: [], model: "other/model", searchMode: "academic", text: "one" });
        setPaused(chat.threadId, true);

        const view = render(<ComposerPromptQueue />);

        await user.click(screen.getByRole("button", { name: "Send next" }));
        await drain();

        expect(chat.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.items).toHaveLength(1);

        choice.pending = false;
        view.rerender(<ComposerPromptQueue />);
        await drain();

        expect(chat.sendMessage).toHaveBeenCalledWith("one", [], {
            clientMessageId: expect.any(String),
            keepWhenInProgress: true,
            draftFrom: undefined,
            model: "other/model",
            searchMode: "academic",
        });
    });

    it("does not send an old unpaused queue's head when the endpoint list answers, as no send was waiting for it", async () => {
        const { enqueue } = usePromptQueueStore.getState();

        chat.error = undefined;
        choice.pending = true;
        enqueue(chat.threadId, { attachments: [], model: "other/model", text: "old" });

        const view = render(<ComposerPromptQueue />);

        choice.pending = false;
        view.rerender(<ComposerPromptQueue />);
        await drain();

        expect(chat.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.items).toHaveLength(1);
    });

    it("does not replay a deferred send onto a different message that heads the queue by then", async () => {
        const user = userEvent.setup();

        const { enqueue, remove, setPaused } = usePromptQueueStore.getState();

        choice.pending = true;
        enqueue(chat.threadId, { attachments: [], id: "first", model: "other/model", text: "first" });
        setPaused(chat.threadId, true);

        const view = render(<ComposerPromptQueue />);

        await user.click(screen.getByRole("button", { name: "Send next" }));
        await drain();
        act(() => {
            remove(chat.threadId, "first");
            enqueue(chat.threadId, { attachments: [], id: "second", text: "second" });
        });
        choice.pending = false;
        view.rerender(<ComposerPromptQueue />);
        await drain();

        expect(chat.sendMessage).not.toHaveBeenCalled();
    });

    it("keeps the draft queued when the custom endpoint list could not be read, tells the user, and lets Send next send it on the chat's own model", async () => {
        const user = userEvent.setup();

        const { enqueue } = usePromptQueueStore.getState();

        chat.error = undefined;
        choice.failed = true;
        enqueue(chat.threadId, { attachments: [], model: "other/model", searchMode: "academic", text: "one" });
        chat.isStreaming = true;

        const view = render(<ComposerPromptQueue />);

        // The reply ends: nothing sends by itself on picks it cannot honour, and the user is told.
        chat.isStreaming = false;
        view.rerender(<ComposerPromptQueue />);
        await drain();

        expect(chat.sendMessage).not.toHaveBeenCalled();
        expect(toast.showError).toHaveBeenCalledOnce();
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.items).toHaveLength(1);

        // Not blocked for good: Send next sends it, without the picks, and says so.
        await user.click(screen.getByRole("button", { name: "Send next" }));
        await drain();

        expect(chat.sendMessage).toHaveBeenCalledWith("one", [], { clientMessageId: expect.any(String), keepWhenInProgress: true, draftFrom: undefined });
        expect(toast.showInfo).toHaveBeenCalled();
    });

    it("returns focus to the message's Edit button when its editor closes, on Escape and after a save", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        for (const text of ["one", "two"]) {
            enqueue(chat.threadId, { attachments: [], text });
        }

        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        act(() => {
            screen.getByLabelText("Edit queued message 1").focus();
        });
        await user.keyboard("{Escape}");

        // Focus placement (document.activeElement) is what this test asserts.
        // eslint-disable-next-line testing-library/no-node-access
        expect(document.activeElement).toBe(screen.getByLabelText("Edit queued message 1"));

        await user.click(screen.getByLabelText("Edit queued message 2"));
        await user.clear(screen.getByLabelText("Edit queued message 2"));
        await user.type(screen.getByLabelText("Edit queued message 2"), "two, changed");
        await user.click(screen.getByRole("button", { name: "Save" }));

        // eslint-disable-next-line testing-library/no-node-access
        expect(document.activeElement).toBe(screen.getByLabelText("Edit queued message 2"));
    });

    it("refuses to save a draft that is only hidden characters, and keeps the old text", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "kept" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        await user.clear(screen.getByLabelText("Edit queued message 1"));
        await user.type(screen.getByLabelText("Edit queued message 1"), "​");

        expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);

        // The keyboard save is refused the same way: the editor stays open, and the queued text is kept.
        act(() => {
            screen.getByLabelText("Edit queued message 1").focus();
        });
        await user.keyboard("{Control>}{Enter}{/Control}");

        expect(screen.getByLabelText("Edit queued message 1")).toBeTruthy();
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.items.map((item) => item.text)).toEqual(["kept"]);
    });

    it("holds the head's send while its text is open, and sends the edited text once the edit closes", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        await user.clear(screen.getByLabelText("Edit queued message 1"));
        await user.type(screen.getByLabelText("Edit queued message 1"), "one, fixed");

        expect((screen.getByRole("button", { name: "Send next" }) as HTMLButtonElement).disabled).toBe(true);

        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(usePromptQueueStore.getState().queues[chat.threadId]?.items.map((item) => item.text)).toEqual(["one, fixed"]);

        await user.click(screen.getByRole("button", { name: "Send next" }));
        await vi.waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("one, fixed", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
            }),
        );
    });

    it("keeps an unsaved draft when its chip remounts", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "draft me" });
        setPaused(chat.threadId, true);

        const { unmount } = render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        await user.clear(screen.getByLabelText("Edit queued message 1"));
        await user.type(screen.getByLabelText("Edit queued message 1"), "typed, not saved");
        unmount();

        render(<ComposerPromptQueue />);

        expect((screen.getByLabelText("Edit queued message 1") as HTMLTextAreaElement).value).toBe("typed, not saved");
    });

    it("keeps one open editor per thread: another message's Edit waits, and the open draft is not replaced", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        for (const text of ["one", "two"]) {
            enqueue(chat.threadId, { attachments: [], text });
        }

        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        await user.clear(screen.getByLabelText("Edit queued message 1"));
        await user.type(screen.getByLabelText("Edit queued message 1"), "one, typed");

        expect((screen.getByLabelText("Edit queued message 2") as HTMLButtonElement).disabled).toBe(true);

        // The store itself refuses a second editor, whatever the caller.
        useQueueEditStore.getState().start(chat.threadId, "some-other-id", "replacement");

        expect((screen.getByLabelText("Edit queued message 1") as HTMLTextAreaElement).value).toBe("one, typed");
    });

    it("does not send another thread's head when the chat switches while this thread's head is being edited", async () => {
        const user = userEvent.setup();

        chat.error = undefined;

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue("thread-1", { attachments: [], text: "one" });
        setPaused("thread-1", true);
        enqueue("thread-2", { attachments: [], text: "other thread's head" });

        chat.threadId = "thread-1";

        const { rerender } = render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));

        chat.threadId = "thread-2";
        rerender(<ComposerPromptQueue />);

        await act(async () => {
            await Promise.resolve();
        });

        expect(chat.sendMessage).not.toHaveBeenCalled();
    });

    it("drops an open editor with the queues when the session ends, so the thread's next message can be edited", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        setPaused(chat.threadId, true);

        const { rerender } = render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));

        clearPromptQueues();

        enqueue(chat.threadId, { attachments: [], text: "fresh" });
        setPaused(chat.threadId, true);
        rerender(<ComposerPromptQueue />);

        expect((screen.getByLabelText("Edit queued message 1") as HTMLButtonElement).disabled).toBe(false);
    });

    it("saving an edit does not count as a new arrival: an idle, unpaused queue left unsent stays unsent", async () => {
        const user = userEvent.setup();

        chat.error = undefined;

        const { enqueue } = usePromptQueueStore.getState();

        // Queued before the chip mounts: the queue is idle and unpaused, and nothing in it has arrived since the mount.
        enqueue(chat.threadId, { attachments: [], text: "one" });
        enqueue(chat.threadId, { attachments: [], text: "two" });
        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 2"));
        await user.clear(screen.getByLabelText("Edit queued message 2"));
        await user.type(screen.getByLabelText("Edit queued message 2"), "two, edited");
        await user.click(screen.getByRole("button", { name: "Save" }));

        await act(async () => {
            await Promise.resolve();
        });

        expect(chat.sendMessage).not.toHaveBeenCalled();
    });

    it("sends nothing when an edit of a paused head is cancelled", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        await act(async () => {
            await Promise.resolve();
        });

        expect(chat.sendMessage).not.toHaveBeenCalled();
    });

    it("busy send retry: a send requested during a busy send runs once, when the busy send sent nothing", async () => {
        const user = userEvent.setup();

        chat.error = undefined;

        let finish: (value: { outcome: "withdrawn" }) => void = () => {};

        // The lib target has no `Promise.withResolvers` yet.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const promise = new Promise<{ outcome: "withdrawn" }>((resolve: (value: PromiseLike<{ outcome: "withdrawn" }> | { outcome: "withdrawn" }) => void) => {
            finish = resolve;
        });

        withdrawSteer.mockReturnValue(promise);

        const view = render(<ComposerPromptQueue />);

        // The arrival starts a send, which waits on the steer withdrawal: that call holds the flag.
        await act(async () => {
            usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], steer: { id: "steer-1", streamId: "stream-1" }, text: "steered" });
        });

        // The reply fails meanwhile, so the arrival's call may not send; Send next asks for one during that call.
        chat.error = new Error("the reply failed");
        view.rerender(<ComposerPromptQueue />);
        await user.click(screen.getByRole("button", { name: "Send next" }));

        await act(async () => {
            finish({ outcome: "withdrawn" });
        });

        // Send next is explicit: it goes despite the error, once.
        await waitFor(() => expect(chat.sendMessage).toHaveBeenCalledTimes(1));
        expect(chat.sendMessage).toHaveBeenCalledWith("steered", [], { clientMessageId: expect.any(String), keepWhenInProgress: true, draftFrom: undefined });
    });

    it("busy send retry: a send requested during a busy send is dropped when the busy send sends, so nothing goes twice", async () => {
        const user = userEvent.setup();

        chat.error = undefined;

        let finish: (value: { outcome: "withdrawn" }) => void = () => {};

        // The lib target has no `Promise.withResolvers` yet.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const promise = new Promise<{ outcome: "withdrawn" }>((resolve: (value: PromiseLike<{ outcome: "withdrawn" }> | { outcome: "withdrawn" }) => void) => {
            finish = resolve;
        });

        withdrawSteer.mockReturnValue(promise);

        render(<ComposerPromptQueue />);

        await act(async () => {
            usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], steer: { id: "steer-1", streamId: "stream-1" }, text: "steered" });
        });

        await user.click(screen.getByRole("button", { name: "Send next" }));

        await act(async () => {
            finish({ outcome: "withdrawn" });
        });

        await act(async () => {
            await Promise.resolve();
        });

        expect(chat.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("sends a send held for a chat when the user comes back to it while it is idle", async () => {
        chat.error = undefined;
        chat.threadId = "thread-1";

        usePromptQueueStore.getState().enqueue("thread-2", { attachments: [], text: "held for two" });

        useQueueEditStore.getState().holdSend("thread-2", false);

        const view = render(<ComposerPromptQueue />);

        chat.threadId = "thread-2";
        view.rerender(<ComposerPromptQueue />);

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("held for two", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
            }),
        );
    });

    it("moving another message ahead of an open head edit does not release the edit's held send", async () => {
        const user = userEvent.setup();

        chat.error = undefined;

        const { enqueue } = usePromptQueueStore.getState();

        // Queued before the chip mounts: idle and unpaused, nothing has arrived since the mount.
        enqueue(chat.threadId, { attachments: [], text: "one" });
        enqueue(chat.threadId, { attachments: [], text: "two" });
        const headId = usePromptQueueStore.getState().queues[chat.threadId]?.items[0]?.id;

        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        useQueueEditStore.getState().holdSend(chat.threadId, false, headId);

        // "two" moves ahead of the edited head: the head changes, but the edit is still open.
        await user.click(screen.getByLabelText("Move queued message 2 up"));

        await act(async () => {
            await Promise.resolve();
        });

        expect(chat.sendMessage).not.toHaveBeenCalled();
        expect(screen.getByLabelText("Edit queued message 2")).toBeTruthy();
    });

    it("a chat that mounts idle sends the send held for it, so a remount after its reply ended is not stalled", async () => {
        chat.error = undefined;
        chat.threadId = "thread-2";

        usePromptQueueStore.getState().enqueue("thread-2", { attachments: [], text: "held on remount" });
        useQueueEditStore.getState().holdSend("thread-2", false);

        render(<ComposerPromptQueue />);

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("held on remount", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
            }),
        );
    });

    it("an explicit held send does not clear a pause a failed permission-mode save set", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        setPaused(chat.threadId, true);
        useQueueEditStore.getState().markFailedSave(chat.threadId, true);
        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        useQueueEditStore.getState().holdSend(chat.threadId, true);
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        await act(async () => {
            await Promise.resolve();
        });

        expect(chat.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.paused).toBe(true);
    });

    it("an explicit held send does not lift a Stop's pause when no chat error is set", async () => {
        const user = userEvent.setup();

        chat.error = undefined;

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        useQueueEditStore.getState().holdSend(chat.threadId, true);
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        await act(async () => {
            await Promise.resolve();
        });

        expect(chat.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.paused).toBe(true);
    });

    it("a reply that ends in an error sends an explicit held send, reading the queue's live pause", async () => {
        chat.error = undefined;
        chat.isStreaming = true;

        usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "held through the error" });
        useQueueEditStore.getState().holdSend(chat.threadId, true);

        const view = render(<ComposerPromptQueue />);

        // The reply fails and ends: the queue may be paused in the same commit, so the release must not use the render's value.
        chat.error = new Error("the reply failed");
        chat.isStreaming = false;
        view.rerender(<ComposerPromptQueue />);

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("held through the error", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
            }),
        );
    });

    it("an explicit held send does not lift a manual Stop's pause, even with a chat error set", async () => {
        const user = userEvent.setup();

        chat.error = new Error("the reply failed");

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        // A manual Stop pauses without the error's mark.
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        useQueueEditStore.getState().holdSend(chat.threadId, true);
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        await act(async () => {
            await Promise.resolve();
        });

        expect(chat.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues[chat.threadId]?.paused).toBe(true);
    });

    it("Send next replaces a hold the queue left, so a later error cannot send it unasked", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        setPaused(chat.threadId, true);
        useQueueEditStore.getState().holdSend(chat.threadId, true);
        render(<ComposerPromptQueue />);

        await user.click(screen.getByRole("button", { name: "Send next" }));

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("one", [], { clientMessageId: expect.any(String), keepWhenInProgress: true, draftFrom: undefined }),
        );
        expect(useQueueEditStore.getState().held[chat.threadId]).toBeUndefined();
    });

    it("a hold for an edited message moves to the message's new id on save, so its send fulfils it", async () => {
        const user = userEvent.setup();

        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);

        const oldId = usePromptQueueStore.getState().queues[chat.threadId]?.items[0]?.id;

        await user.click(screen.getByLabelText("Edit queued message 1"));
        useQueueEditStore.getState().holdSend(chat.threadId, true, oldId);
        await user.clear(screen.getByLabelText("Edit queued message 1"));
        await user.type(screen.getByLabelText("Edit queued message 1"), "one, edited");
        await user.click(screen.getByRole("button", { name: "Save" }));
        await user.click(screen.getByRole("button", { name: "Send next" }));

        await waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("one, edited", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
            }),
        );
        expect(useQueueEditStore.getState().held[chat.threadId]).toBeUndefined();
    });

    it("closing an edit after another message moved ahead of it sends nothing: the hold names the edited message", async () => {
        const user = userEvent.setup();

        chat.error = undefined;

        const { enqueue } = usePromptQueueStore.getState();

        // Queued before the chip mounts: idle and unpaused, nothing has arrived since the mount.
        enqueue(chat.threadId, { attachments: [], text: "one" });
        enqueue(chat.threadId, { attachments: [], text: "two" });
        const headId = usePromptQueueStore.getState().queues[chat.threadId]?.items[0]?.id;

        render(<ComposerPromptQueue />);

        await user.click(screen.getByLabelText("Edit queued message 1"));
        useQueueEditStore.getState().holdSend(chat.threadId, true, headId);

        // "two" moves ahead of the edited "one", then the edit is cancelled.
        await user.click(screen.getByLabelText("Move queued message 2 up"));
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        await act(async () => {
            await Promise.resolve();
        });

        expect(chat.sendMessage).not.toHaveBeenCalled();
        expect(useQueueEditStore.getState().held[chat.threadId]?.id).toBe(headId);
    });

    it("moves a dropped message to where it lands in the queue", async () => {
        const { enqueue, setPaused } = usePromptQueueStore.getState();

        for (const text of ["one", "two", "three"]) {
            enqueue(chat.threadId, { attachments: [], text });
        }

        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);
        const [one, , three] = usePromptQueueStore.getState().queues[chat.threadId]?.items ?? [];

        act(() => {
            drag.onDragEnd?.({ active: { id: three!.id }, over: { id: one!.id } });
        });

        await nextFrame();

        expect((usePromptQueueStore.getState().queues[chat.threadId]?.items ?? []).map((item) => item.text)).toStrictEqual(["three", "one", "two"]);
        expect(screen.getByText("Moved to position 1")).toBeTruthy();
    });

    it("refuses a drop across a pending steer, and announces no move for it", () => {
        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue(chat.threadId, { attachments: [], text: "one" });
        enqueue(chat.threadId, { attachments: [], steer: { id: "steer-1", streamId: "stream-1" }, text: "steered" });
        enqueue(chat.threadId, { attachments: [], text: "two" });
        setPaused(chat.threadId, true);
        render(<ComposerPromptQueue />);
        const [one, , two] = usePromptQueueStore.getState().queues[chat.threadId]?.items ?? [];

        act(() => {
            drag.onDragEnd?.({ active: { id: two!.id }, over: { id: one!.id } });
        });

        expect((usePromptQueueStore.getState().queues[chat.threadId]?.items ?? []).map((item) => item.text)).toStrictEqual(["one", "steered", "two"]);
        expect(screen.queryByText(MOVED_TO)).toBeNull();
    });

    it("says why Send next is unavailable while the mode saves, and sends the queue once it has", async () => {
        chat.error = undefined;
        usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "queued" });

        const view = render(<ComposerPromptQueue />);
        const status = () => screen.getAllByRole("status")[0]!;
        const sendNext = () => screen.getByRole("button", { name: "Send next" }) as HTMLButtonElement;

        expect(status().textContent).toBe("1 queued");
        expect(sendNext().disabled).toBe(false);

        chat.saving = true;
        view.rerender(<ComposerPromptQueue />);

        expect(status().textContent).toBe("1 queued — waiting for the permission mode to save");
        expect(sendNext().disabled).toBe(true);

        chat.saving = false;
        view.rerender(<ComposerPromptQueue />);

        // The queue moves on once the save has ended, which is what the waiting text promised.
        await vi.waitFor(() =>
            expect(chat.sendMessage).toHaveBeenCalledWith("queued", [], {
                clientMessageId: expect.any(String),
                keepWhenInProgress: true,
                draftFrom: undefined,
            }),
        );
    });

    it("does not promise a send after the save when the queue is held", () => {
        usePromptQueueStore.getState().enqueue(chat.threadId, { attachments: [], text: "queued" });
        usePromptQueueStore.getState().setPaused(chat.threadId, true);
        chat.saving = true;

        render(<ComposerPromptQueue />);

        expect(screen.getAllByRole("status")[0]?.textContent).toBe("1 queued");
    });

    describe("a message proposed for someone else's reply", () => {
        const propose = () => {
            usePromptQueueStore
                .getState()
                .enqueue(chat.threadId, { attachments: [], steer: { id: "steer-1", streamId: "stream-1", teammate: true }, text: "proposed" });
        };
        const replySays = (state: Record<string, unknown>) => {
            chat.stream = { ownSteers: [{ steerId: "steer-1", ...state }], streamId: "stream-1" };
            chat.readAt = Date.now();
        };

        afterEach(() => {
            vi.useRealTimers();
        });

        it("shows the veto window, counts it down while the owner looks and stops at zero", () => {
            vi.useFakeTimers();
            chat.isStreaming = true;
            propose();
            replySays({ status: "held", windowMs: 8000 });

            const view = render(<ComposerPromptQueue />);

            expect(screen.getByRole("listitem").textContent).toContain("Waiting for the owner (8 s):");

            replySays({ remainingMs: 3000, status: "held", windowMs: 8000 });
            view.rerender(<ComposerPromptQueue />);

            expect(screen.getByRole("listitem").textContent).toContain("Waiting for the owner (3 s):");

            act(() => {
                vi.advanceTimersByTime(10_000);
            });

            expect(screen.getByRole("listitem").textContent).toContain("Waiting for the owner (0 s):");
        });

        it("goes back to the whole window once the owner's viewing lapses", () => {
            vi.useFakeTimers();
            chat.isStreaming = true;
            propose();
            replySays({ freshForMs: 4000, remainingMs: 6000, status: "held", windowMs: 8000 });

            render(<ComposerPromptQueue />);

            expect(screen.getByRole("listitem").textContent).toContain("Waiting for the owner (6 s):");

            act(() => {
                vi.advanceTimersByTime(5000);
            });

            expect(screen.getByRole("listitem").textContent).toContain("Waiting for the owner (8 s):");
        });

        it("shows no seconds for a message only the owner's accept adds", () => {
            chat.isStreaming = true;
            propose();
            replySays({ status: "held", windowMs: 0 });

            render(<ComposerPromptQueue />);

            expect(screen.getByRole("listitem").textContent).toContain("Waiting for the owner:");
        });

        it.each([
            ["Ada", "Ada did not add your message to their reply, so it was not sent."],
            [undefined, "The chat's owner did not add your message to their reply, so it was not sent."],
        ])("says who kept it out (%s)", async (name, notice) => {
            chat.isStreaming = true;
            chat.ownerName = name;
            propose();
            replySays({ status: "vetoed" });

            render(<ComposerPromptQueue />);

            await vi.waitFor(() => expect(toast.showInfo).toHaveBeenCalledWith(notice));
        });
    });
});

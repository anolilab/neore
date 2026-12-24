/**
 * `/fork` typed in the composer forks the chat and sends nothing: not to the model, not into the queue behind a running reply. A
 * fork that does not happen, for whatever reason, leaves the draft as it was.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode, Ref } from "react";
import { useEffect, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";

import type { ComposerInputAreaRef } from "./composer-input-area";

const harness = vi.hoisted(() => {
    return {
        flag: true as boolean | undefined,
        /** What `/fork` answers: whether the chat was forked. */
        fork: vi.fn(async (_call: { hasFiles: boolean; isStreaming: boolean; text: string }) => true),
        /** Whether the chat has a finished reply the person owns, as the source reports it. */
        hasTarget: true,
        followUpSteer: false,
        isStreaming: false,
        openSettings: vi.fn(),
        /** The runner's report: `steer` gives the composer its steer control. */
        runner: null as unknown,
        sendMessage: vi.fn(async () => undefined),
        showError: vi.fn(),
        showInfo: vi.fn(),
        sseStreamState: null as string | null,
        threadId: undefined as string | undefined,
    };
});

vi.mock("@/features/connection/hooks/use-connection", () => {
    return { useConnectionView: () => "online" };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/lib/analytics/posthog-client", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/analytics/posthog-client")>()), useFeatureFlagEnabled: () => harness.flag };
});

vi.mock("@/components/settings/settings-link", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/components/settings/settings-link")>()), useOpenSettings: () => harness.openSettings };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-1" } }, isPending: false };
        },
    };
});
vi.mock("@/features/auth/hooks/use-invite-only", () => {
    return {
        default: () => {
            return { canSignUp: false, inviteOnly: false, mustSignIn: false, signUpHref: "/auth/sign-in" };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-pending-send", async (importOriginal) => {
    const original = await importOriginal<typeof import("@/features/chat/core/hooks/use-pending-send")>();

    return { ...original, default: () => undefined };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatActions: () => {
            return { cancelStream: vi.fn(), jwtToken: "", sendMessage: harness.sendMessage };
        },
        useChatIsRunning: () => harness.isStreaming,
        useChatIsStreaming: () => {
            return { isStreaming: harness.isStreaming, sseStreamState: harness.sseStreamState };
        },
        useChatLunora: () => {
            return {};
        },
        useChatMessages: () => {
            return { isStreaming: false, messages: [], messagesStatus: "loaded" };
        },
        useChatThread: () => {
            return { isNewThread: harness.threadId === undefined, threadId: harness.threadId };
        },
    };
});

vi.mock("@/features/layout/hooks/use-ui-state", () => {
    return {
        useUserPreferences: () => {
            return { sendBehavior: "enter" };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-comparison-chat", () => {
    return {
        default: () => {
            return { isLoading: false, sendComparisonMessage: vi.fn(async () => undefined) };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-runner-capabilities", () => {
    return { default: () => harness.runner };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: harness.followUpSteer ? { followUpSteer: true } : null };
        },
    };
});

vi.mock("@/lib/auth/server-functions", () => {
    return { default: vi.fn() };
});

vi.mock("@/lib/toast", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/toast")>()), showError: harness.showError, showInfo: harness.showInfo };
});

vi.mock("@/lib/env", () => {
    return { default: { VITE_LUNORA_URL: "http://localhost:8788" } };
});

vi.mock("@/lib/lunora/crpc", () => {
    const proxy: unknown = new Proxy(() => undefined, {
        apply: () => {
            return { mutationFn: async () => undefined };
        },
        get: () => proxy,
    });

    return {
        useAction: () => async () => undefined,
        useCRPC: () => proxy,
        useLunoraActionOptions: () => {
            return { mutationFn: async () => undefined };
        },
    };
});

vi.mock("./composer-tiptap/use-composer-autocomplete", () => {
    return { default: () => undefined };
});

// The input row stands in with its contract: a send control, a paste control that hands the composer a clipboard, and the notice slot.
const InputArea = ({
    onFork,
    onPaste,
    onQueue,
    onSteer,
    onSubmit,
    ref,
    secretNotice,
}: {
    onFork?: () => Promise<boolean>;
    onPaste?: (event: unknown) => void;
    onQueue?: () => void;
    onSteer?: () => void;
    onSubmit: () => void;
    ref?: Ref<ComposerInputAreaRef>;
    secretNotice?: ReactNode;
}) => {
    useImperativeHandle(ref, () => {
        return { blur: () => undefined, focus: () => undefined, getEditor: () => null };
    });

    const paste = (text: string) => {
        onPaste?.({
            clipboardData: { getData: (type: string) => (type === "text/plain" ? text : ""), items: [], types: ["text/plain"] },
            defaultPrevented: false,
            preventDefault: () => undefined,
        });
    };

    return (
        <div>
            <button onClick={onSubmit} type="button">
                Send
            </button>
            {onFork && (
                <button
                    onClick={() => {
                        onFork().catch(() => undefined);
                    }}
                    type="button"
                >
                    Fork from the menu
                </button>
            )}
            {onQueue && (
                <button onClick={onQueue} type="button">
                    Queue
                </button>
            )}
            {onSteer && (
                <button onClick={onSteer} type="button">
                    Steer
                </button>
            )}
            <button onClick={() => paste(useChatUIStore.getState().composerText)} type="button">
                Paste the draft
            </button>
            <div data-testid="notice">{secretNotice}</div>
        </div>
    );
};

vi.mock("@/features/chat/fork/fork-command-source", () => {
    const ForkSource = ({ onChange }: { onChange: (state: { fork: typeof harness.fork; hasTarget: boolean }) => void }) => {
        useEffect(() => {
            onChange({ fork: harness.fork, hasTarget: harness.hasTarget });
        }, [onChange]);

        return null;
    };

    return { default: ForkSource };
});

vi.mock("./composer-input-area", () => {
    return { default: InputArea };
});

for (const path of [
    "@/features/chat/voice-mode/auto-read-replies",
    "@/features/chat/voice-mode/voice-mode-button",
    "@/features/chat/prompt-improvement/components/composer-prompt-improvement-button",
    "@/features/chat/components/reference-picker/reference-strip",
    "./completion-sound",
    "./composer-prompt-queue",
    "./reply-complete-announcement",
    "./turn-step-announcement",
]) {
    vi.doMock(path, () => {
        return { default: () => null };
    });
}

const { default: ComposerInput } = await import("./composer-input");

const renderComposer = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ComposerInput />
        </QueryClientProvider>,
    );

const pressSend = () => {
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
};

/** The draft is typed once the composer shows: a bare command already in the box when it mounts is a leftover of another chat and is dropped. */
const typeDraft = (text: string): void => {
    act(() => {
        useChatUIStore.getState().setComposerText(text);
    });
};

const forked = async (): Promise<void> => {
    await act(async () => {
        await Promise.resolve();
    });
};

describe("ComposerInput with /fork in the draft", () => {
    beforeEach(() => {
        harness.threadId = "thread-1";
        harness.hasTarget = true;
        harness.isStreaming = false;
        harness.sseStreamState = null;
        harness.fork.mockImplementation(async () => true);
        usePromptQueueStore.setState({ queues: {} });
    });

    afterEach(() => {
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        vi.clearAllMocks();
        harness.threadId = undefined;
        harness.isStreaming = false;
        harness.sseStreamState = null;
        harness.runner = null;
        useChatUIStore.setState({ composerAttachments: [] });
    });

    it("forks and sends nothing to the model, then takes the command from the draft", async () => {
        renderComposer();
        typeDraft("/fork");
        pressSend();
        await forked();

        expect(harness.fork).toHaveBeenCalledExactlyOnceWith({ hasFiles: false, isStreaming: false, text: "/fork" });
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("");
    });

    it("keeps the draft when the fork is refused", async () => {
        harness.fork.mockImplementation(async () => false);
        renderComposer();
        typeDraft("/fork");
        pressSend();
        await forked();

        expect(harness.fork).toHaveBeenCalledOnce();
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("/fork");
    });

    it("keeps text typed after the command, runs nothing of it as a message, and leaves the refusal to the fork", async () => {
        harness.fork.mockImplementation(async () => false);
        renderComposer();
        typeDraft("/fork try another way");
        pressSend();
        await forked();

        expect(harness.fork).toHaveBeenCalledExactlyOnceWith({ hasFiles: false, isStreaming: false, text: "/fork try another way" });
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("/fork try another way");
    });

    it("is not queued behind a reply that streams, nor sent: the fork says it must wait", async () => {
        harness.isStreaming = true;
        harness.sseStreamState = "stream-1";
        harness.fork.mockImplementation(async () => false);
        renderComposer();
        typeDraft("/fork");
        pressSend();
        await forked();

        expect(harness.fork).toHaveBeenCalledExactlyOnceWith({ hasFiles: false, isStreaming: true, text: "/fork" });
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues["thread-1"]?.items ?? []).toEqual([]);
        expect(useChatUIStore.getState().composerText).toBe("/fork");
    });

    it("leaves a draft that changed while the fork was out", async () => {
        let finish: (forkedNow: boolean) => void = () => {};

        harness.fork.mockImplementation(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the configured Node range (22.0) predates it
                await new Promise<boolean>((resolve) => {
                    finish = resolve;
                }),
        );
        renderComposer();
        typeDraft("/fork");
        pressSend();
        act(() => {
            useChatUIStore.getState().setComposerText("/fork and one more thing");
        });
        await act(async () => {
            finish(true);
            await Promise.resolve();
        });

        expect(useChatUIStore.getState().composerText).toBe("/fork and one more thing");
    });

    it("still sends an ordinary message", async () => {
        renderComposer();
        typeDraft("hello");
        pressSend();
        await forked();

        expect(harness.fork).not.toHaveBeenCalled();
        expect(harness.sendMessage).toHaveBeenCalledOnce();
    });

    it("offers the menu's /fork with a finished reply and nothing streaming", async () => {
        renderComposer();
        await forked();

        expect(screen.getByRole("button", { name: "Fork from the menu" })).toBeTruthy();
    });

    it("offers no menu /fork without a finished reply", async () => {
        harness.hasTarget = false;
        renderComposer();
        await forked();

        expect(screen.queryByRole("button", { name: "Fork from the menu" })).toBeNull();
    });

    it("offers no menu /fork while a reply streams", async () => {
        harness.isStreaming = true;
        harness.sseStreamState = "stream-1";
        renderComposer();
        await forked();

        expect(screen.queryByRole("button", { name: "Fork from the menu" })).toBeNull();
    });

    it("runs the menu's /fork as the bare command", async () => {
        renderComposer();
        await forked();
        fireEvent.click(screen.getByRole("button", { name: "Fork from the menu" }));
        await forked();

        expect(harness.fork).toHaveBeenCalledExactlyOnceWith({ hasFiles: false, isStreaming: false, text: "/fork" });
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });
    it("is not steered into a running reply by the Steer button: it refuses and keeps the draft", async () => {
        harness.isStreaming = true;
        harness.sseStreamState = "stream-1";
        harness.runner = { groups: { turns: { followUp: { kind: "steer" } } } };
        harness.fork.mockImplementation(async () => false);
        renderComposer();
        typeDraft("/fork");
        fireEvent.click(screen.getByRole("button", { name: "Steer" }));
        await forked();

        expect(harness.fork).toHaveBeenCalledExactlyOnceWith({ hasFiles: false, isStreaming: true, text: "/fork" });
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues["thread-1"]?.items ?? []).toEqual([]);
        expect(useChatUIStore.getState().composerText).toBe("/fork");
    });

    it("is not queued by the Queue button while a reply streams", async () => {
        harness.isStreaming = true;
        harness.sseStreamState = "stream-1";
        harness.fork.mockImplementation(async () => false);
        renderComposer();
        typeDraft("/fork");
        fireEvent.click(screen.getByRole("button", { name: "Queue" }));
        await forked();

        expect(harness.fork).toHaveBeenCalledOnce();
        expect(usePromptQueueStore.getState().queues["thread-1"]?.items ?? []).toEqual([]);
        expect(useChatUIStore.getState().composerText).toBe("/fork");
    });

    it.each([
        ["a finished upload", "complete"],
        ["an upload still going", "uploading"],
    ] as const)("is not sent with %s: it refuses, and the text and the file stay", async (_label: string, status: "complete" | "uploading") => {
        harness.fork.mockImplementation(async (call: { hasFiles: boolean }) => !call.hasFiles);
        renderComposer();
        typeDraft("/fork");
        act(() => {
            useChatUIStore.setState({
                composerAttachments: [{ file: new File(["x"], "notes.txt"), id: "file-1", name: "notes.txt", status, type: "file" }],
            });
        });
        pressSend();
        await forked();

        expect(harness.fork).toHaveBeenCalledExactlyOnceWith({ hasFiles: true, isStreaming: false, text: "/fork" });
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues["thread-1"]?.items ?? []).toEqual([]);
        expect(useChatUIStore.getState().composerText).toBe("/fork");
        expect(useChatUIStore.getState().composerAttachments).toHaveLength(1);
    });

    it("leaves another chat's /fork when the fork it started in the first chat finishes", async () => {
        let finish: (forkedNow: boolean) => void = () => {};

        harness.fork.mockImplementation(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the configured Node range (22.0) predates it
                await new Promise<boolean>((resolve) => {
                    finish = resolve;
                }),
        );

        const view = renderComposer();

        typeDraft("/fork");
        pressSend();

        // The person moves to another chat and types the same command there while the first fork is still out.
        harness.threadId = "thread-2";
        view.rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ComposerInput />
            </QueryClientProvider>,
        );
        typeDraft("/fork");

        await act(async () => {
            finish(true);
            await Promise.resolve();
        });

        expect(useChatUIStore.getState().composerText).toBe("/fork");
    });
    it("is neither sent nor fanned out by a composer that has an override, a model comparison's: it refuses and keeps the draft", async () => {
        const override = vi.fn();

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ComposerInput onSubmitOverride={override} />
            </QueryClientProvider>,
        );
        typeDraft("/fork");
        pressSend();
        await forked();

        expect(override).not.toHaveBeenCalled();
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(harness.fork).not.toHaveBeenCalled();
        expect(harness.showInfo).toHaveBeenCalledWith("/fork cannot be used here. Open the chat itself to fork it.", expect.anything());
        expect(useChatUIStore.getState().composerText).toBe("/fork");
    });
});

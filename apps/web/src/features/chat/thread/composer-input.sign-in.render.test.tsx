/**
 * Under invite-only a guest's send is held for sign-in. A plain send is held in `ChatProvider.sendMessage`; a
 * comparison send (`onSubmitOverride`, or comparison mode) never reaches it, so the composer holds it itself:
 * nothing is sent, the draft stays, and the sign-in prompt opens.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import type { ReactNode, Ref } from "react";
import { useEffect, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useLoginPromptStore } from "@/features/auth/stores/login-prompt-store";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import type { QueuedChatPrompt } from "@/features/chat/core/stores/prompt-queue-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { requestComposerRestore } from "@/features/chat/core/utils/composer-restore";
import { requestComposerSubmit } from "@/features/chat/core/utils/composer-submit";
import { clearSendStarting, fanOutKeyOf, isSendStarting, markSendStarting } from "@/features/chat/core/utils/send-in-flight";
import { setDraftBound } from "@/features/chat/split/composer-drafts";
import { appendToComposerFor, leaveSplitView } from "@/features/chat/split/pane-state";
import { useSplitLayoutStore } from "@/features/chat/split/split-layout-store";
import { prefillComposer } from "@/features/chat/thread/composer-prefill";
import { useSidebarThreadOrderStore } from "@/features/chat/thread-list/stores/sidebar-thread-order-store";
import { isComposerAutofocusSuppressed } from "@/features/keyboard/lib/send-and-next-binding";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import type { ComposerInputAreaRef } from "./composer-input-area";
import type { ComposerTiptapEditorRef } from "./composer-tiptap/composer-tiptap-editor";
import PromptChip from "./composer-tiptap/extensions/prompt-chip";
import QuoteChip from "./composer-tiptap/extensions/quote-chip";
import { appendPlainText, composerCoreExtensionOptions, pastePlainText } from "./composer-tiptap/paste-plain-text";

const harness = vi.hoisted(() => {
    return {
        /** Moves focus into the composer of the thread just opened, once the route has changed. */
        focusComposer: vi.fn((_area?: unknown, _settled?: (focused: boolean) => void, _from?: unknown) => vi.fn()),
        isStreaming: false,
        /** Every mutation the composer calls through `useCRPC`, with its arguments. */
        mutate: vi.fn(async (_args: unknown) => undefined),
        mustSignIn: true,
        /** The router's `navigate`, which the send-and-next command calls once its message is out. */
        // Announces the command's own navigation as the real router does: the watch counts it as the first.
        navigate: vi.fn((..._args: unknown[]): unknown => {
            for (const listener of harness.router.listeners) {
                listener();
            }

            return undefined;
        }),
        /** The router's `subscribe`, which tells a navigation has started: `startNavigation` calls what is subscribed. */
        router: {
            listeners: new Set<() => void>(),
            // Only a navigation-start listener is announced to by `startNavigation`; any other event is kept apart and never fired.
            otherListeners: new Set<() => void>(),
            subscribe(event: string, listener: () => void) {
                const target = event === "onBeforeNavigate" ? harness.router.listeners : harness.router.otherListeners;

                target.add(listener);

                return () => target.delete(listener);
            },
        },
        /** A send held through sign-in, handed back once by `usePendingSend`. */
        pending: undefined as { draftFrom?: string; text: string } | undefined,
        /** The runner's report: `steer` gives the composer its steer control. */
        runner: null as unknown,
        sendComparisonMessage: vi.fn(async () => undefined),
        sendMessage: vi.fn(async () => undefined),
        /** Selects the chat's pane in the split view, which the send-and-next command does before it navigates. */
        showThreadInSplitView: vi.fn(async (_threadId: string, _isCurrent?: () => boolean): Promise<void> => undefined),
        /** The input row's editor; none by default, as a composer before the editor loads. */
        editor: null as ComposerTiptapEditorRef | null,
        /** The person's `followUpSteer` default: a text-only send during a reply steers into it. */
        followUpSteer: false,
        showError: vi.fn(),
        showInfo: vi.fn(),
        /** Proposes a message into someone else's reply. */
        propose: vi.fn(async () => undefined),
        sseStreamState: null as string | null,
        /** The running reply is someone else's and takes a message from this person. */
        takesTeammates: false,
        threadId: undefined as string | undefined,
        view: "online" as "offline" | "online" | "reconnecting",
    };
});

vi.mock("@/features/connection/hooks/use-connection", () => {
    return { useConnectionView: () => harness.view };
});

vi.mock("@tanstack/react-router", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@tanstack/react-router")>()), useNavigate: () => harness.navigate, useRouter: () => harness.router };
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

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-1" } } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-invite-only", () => {
    return {
        default: () => {
            return { canSignUp: false, inviteOnly: true, mustSignIn: harness.mustSignIn, signUpHref: "/auth/sign-in" };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-pending-send", async (importOriginal) => {
    const original = await importOriginal<typeof import("@/features/chat/core/hooks/use-pending-send")>();

    return {
        ...original,
        default: function usePendingSendStub(enabled: boolean, send: (pending: { draftFrom?: string; text: string }) => void) {
            useEffect(() => {
                const { pending } = harness;

                if (enabled && pending !== undefined) {
                    harness.pending = undefined;
                    send(pending);
                }
            });
        },
    };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatActions: () => {
            return { cancelStream: vi.fn(), jwtToken: "", sendMessage: harness.sendMessage };
        },
        useChatIsRunning: () => harness.isStreaming,
        useChatIsStreaming: () => {
            return { isStreaming: harness.isStreaming, sseStreamState: harness.sseStreamState, takesTeammates: harness.takesTeammates };
        },
        useChatLunora: () => {
            return {};
        },
        useChatMessages: () => {
            return { isStreaming: harness.isStreaming, messages: [], messagesStatus: "loaded" };
        },
        useChatThread: () => {
            return { isNewThread: harness.threadId === undefined, threadId: harness.threadId };
        },
    };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: harness.followUpSteer ? { followUpSteer: true } : null };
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

vi.mock("@/features/chat/split/split-layout-store", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/features/chat/split/split-layout-store")>()), showThreadInSplitView: harness.showThreadInSplitView };
});

vi.mock("@/features/chat/split/focus-composer", () => {
    return { COMPOSER_INPUT: '[role="textbox"]', COMPOSER_ONLY: '[data-focus-area="composer"]', focusComposerWhenMounted: harness.focusComposer };
});

vi.mock("@/features/chat/core/hooks/use-comparison-chat", () => {
    return {
        default: () => {
            return { isLoading: false, sendComparisonMessage: harness.sendComparisonMessage };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-runner-capabilities", () => {
    return { default: () => harness.runner };
});

// The upload path reads `VITE_LUNORA_URL` at import time (the env schema and the session-token server function),
// and CI runs without one.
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
            return { mutationFn: harness.mutate };
        },
        get: () => proxy,
    });

    return {
        useCRPC: () => proxy,
        useAction: () => harness.propose,
        useLunoraActionOptions: () => {
            return { mutationFn: async () => undefined };
        },
    };
});

vi.mock("./composer-tiptap/use-composer-autocomplete", () => {
    return { default: () => undefined };
});

const InputArea = ({
    onPaste,
    onQueue,
    onSendAndNext,
    onSteer,
    onSubmit,
    ref,
    value,
}: {
    onPaste?: (event: unknown) => void;
    onQueue?: () => void;
    onSendAndNext?: () => void;
    onSteer?: () => void;
    onSubmit: () => void;
    ref?: Ref<ComposerInputAreaRef>;
    value: string;
}) => {
    useImperativeHandle(ref, () => {
        return { blur: () => undefined, focus: () => undefined, getEditor: () => harness.editor };
    });

    return (
        <div>
            <output aria-label="Draft" onPaste={onPaste}>
                {value}
            </output>
            <button onClick={onSubmit} type="button">
                Send message
            </button>
            {onSendAndNext && (
                <button onClick={onSendAndNext} type="button">
                    Send and next
                </button>
            )}
            {onQueue && (
                <button onClick={onQueue} type="button">
                    Queue message
                </button>
            )}
            {onSteer && (
                <button onClick={onSteer} type="button">
                    Steer
                </button>
            )}
        </div>
    );
};

// The input row stands in with its contract: the draft, the submit control and the editor.
vi.mock("./composer-input-area", () => {
    return { default: InputArea };
});

for (const path of [
    "@/features/chat/voice-mode/auto-read-replies",
    "@/features/chat/voice-mode/voice-mode-button",
    "@/features/chat/prompt-improvement/components/composer-prompt-improvement-button",
    "@/features/chat/components/reference-picker/reference-strip",
    "./completion-sound",
    "@/features/chat/fork/fork-command-source",
    "./composer-prompt-queue",
    "./teammate-steer-panel",
    "./reply-complete-announcement",
    "./turn-step-announcement",
    "./composer-long-text-prompt",
]) {
    vi.doMock(path, () => {
        return { default: () => null };
    });
}

const { default: ComposerInput } = await import("./composer-input");

const renderComposer = (props: Record<string, unknown> = {}) =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ComposerInput {...props} />
        </QueryClientProvider>,
    );

describe("ComposerInput under invite-only", () => {
    beforeEach(() => {
        harness.mustSignIn = true;
        useChatUIStore.getState().setComposerText("compare these");
    });

    afterEach(() => {
        sessionStorage.clear();
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        useLoginPromptStore.getState().setOpen(false);
        vi.clearAllMocks();
    });

    it("holds a guest's comparison fan-out for sign-in instead of sending it", async () => {
        const user = userEvent.setup();

        const onSubmitOverride = vi.fn(async () => undefined);

        renderComposer({ onSubmitOverride });
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(onSubmitOverride).not.toHaveBeenCalled();
        expect(useLoginPromptStore.getState().isOpen).toBe(true);
        expect(useChatUIStore.getState().composerText).toBe("compare these");
        expect(JSON.parse(sessionStorage.getItem("neore:pending-send") ?? "{}")).toMatchObject({ text: "compare these" });
    });

    it("sends a comparison fan-out for an account", async () => {
        const user = userEvent.setup();

        harness.mustSignIn = false;

        const onSubmitOverride = vi.fn(async () => undefined);

        renderComposer({ onSubmitOverride });
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(onSubmitOverride).toHaveBeenCalledWith("compare these", [], undefined);
        expect(useLoginPromptStore.getState().isOpen).toBe(false);
    });
});

describe("ComposerInput paste", () => {
    afterEach(() => {
        harness.threadId = undefined;
        useChatUIStore.getState().clearComposer();
        vi.clearAllMocks();
    });

    it("tells the user, and inserts nothing, when another chat opens while a paste is converted", async () => {
        harness.mustSignIn = false;
        harness.threadId = "chat-a";

        const view = renderComposer();
        const data: Record<string, string> = { "text/html": "<p><b>bold</b> text</p>", "text/plain": "bold text" };

        fireEvent.paste(screen.getByLabelText("Draft"), { clipboardData: { getData: (type: string) => data[type] ?? "", items: [] } });
        harness.threadId = "chat-b";
        view.rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ComposerInput placeholder="streaming now" />
            </QueryClientProvider>,
        );

        await waitFor(() => {
            expect(harness.showError).toHaveBeenCalledWith("The chat changed before the paste was ready, so it was not inserted.");
        });
        expect(useChatUIStore.getState().composerText).toBe("");
    });

    it("tells the user, and inserts nothing, when the composer is locked while a paste is converted", async () => {
        harness.mustSignIn = false;

        const view = renderComposer();
        const data: Record<string, string> = { "text/html": "<p><b>bold</b> text</p>", "text/plain": "bold text" };

        fireEvent.paste(screen.getByLabelText("Draft"), { clipboardData: { getData: (type: string) => data[type] ?? "", items: [] } });
        view.rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ComposerInput disabled />
            </QueryClientProvider>,
        );

        await waitFor(() => {
            expect(harness.showInfo).toHaveBeenCalledWith("The composer was locked before the paste was ready, so it was not inserted.");
        });
        expect(useChatUIStore.getState().composerText).toBe("");
    });
});

describe("ComposerInput paste into an editor with a quote chip", () => {
    let editor: Editor | undefined;

    afterEach(() => {
        editor?.destroy();
        editor = undefined;
        harness.editor = null;
        useChatUIStore.getState().clearComposer();
        vi.clearAllMocks();
    });

    /**
     * An editor holding `content`, as plain as the composer's, the store's draft set to its text as the editor's own updates
     * set it. Without `trailingNode` a chip can end the document.
     */
    const editorWith = (content: object[], trailingNode = true): Editor => {
        const plain = { blockquote: false, bold: false, code: false, codeBlock: false, heading: false, italic: false, strike: false } as const;
        const instance = new Editor({
            content: { content, type: "doc" },
            coreExtensionOptions: composerCoreExtensionOptions,
            extensions: [
                StarterKit.configure(trailingNode ? plain : { ...plain, trailingNode: false }),
                QuoteChip.configure({
                    labels: () => {
                        return { goToReply: "Go to reply" };
                    },
                }),
                PromptChip,
            ],
        });

        editor = instance;
        harness.editor = {
            appendText: (text: string) => appendPlainText(instance, text),
            blur: () => undefined,
            focus: () => undefined,
            getEditor: () => instance,
            isPlainPaste: () => false,
            pasteText: (text: string, at?: Parameters<typeof pastePlainText>[2]) => pastePlainText(instance, text, at),
        };
        useChatUIStore.getState().setComposerText(instance.getText({ blockSeparator: "\n" }));

        return instance;
    };

    const chip = { attrs: { messageId: "m1", text: "quoted" }, type: "quoteChip" };
    const pasteFormatted = (): void => {
        const data: Record<string, string> = { "text/html": "<p><b>bold</b> text</p>", "text/plain": "bold text" };

        fireEvent.paste(screen.getByLabelText("Draft"), { clipboardData: { getData: (type: string) => data[type] ?? "", items: [] } });
    };

    it("takes a named prompt as a chip whose text is the draft, and puts its long copy back as a chip instead of a file", async () => {
        const prompt = `Fix the failing checks.\n${"evidence ".repeat(100)}`;

        harness.mustSignIn = false;
        harness.threadId = "thread-1";
        setDraftBound("thread-1", true);
        renderComposer();

        const instance = editorWith([{ content: [{ text: "hi", type: "text" }], type: "paragraph" }]);

        act(() => {
            prefillComposer("thread-1", prompt, "1 failing check · octo/hello#7");
        });

        expect(useChatUIStore.getState().composerText).toBe(`hi\n\n${prompt}\n\n`);
        expect(instance.state.doc.child(2).type.name).toBe("promptChip");

        const { dom, text } = instance.view.serializeForClipboard(instance.state.doc.slice(0, instance.state.doc.content.size));
        // eslint-disable-next-line unicorn/prefer-dom-node-html-methods -- jsdom has no `getHTML`
        const data: Record<string, string> = { "text/html": dom.innerHTML, "text/plain": text };
        const taken = !fireEvent.paste(screen.getByLabelText("Draft"), { clipboardData: { getData: (type: string) => data[type] ?? "", items: [] } });

        // Left to the editor, which rebuilds the chip (`prompt-chip.test.ts`).
        expect(taken).toBe(false);
        expect(useChatUIStore.getState().composerAttachments).toEqual([]);
        harness.threadId = undefined;
    });

    it("keeps the chip when the document changed but its text did not while the paste was converted", async () => {
        harness.mustSignIn = false;

        renderComposer();

        const instance = editorWith([chip, { content: [{ text: "hi", type: "text" }], type: "paragraph" }]);

        pasteFormatted();
        // Typed and deleted meanwhile: the same text in a new document.
        instance.commands.insertContentAt(instance.state.doc.content.size - 1, "x");
        instance.commands.deleteRange({ from: instance.state.doc.content.size - 2, to: instance.state.doc.content.size - 1 });

        await waitFor(() => {
            expect(instance.getText({ blockSeparator: "\n" })).toBe("> quoted\n\nhi\n**bold** text");
        });
        expect(instance.state.doc.firstChild?.type.name).toBe("quoteChip");
    });

    it("keeps a chip that ends the draft when the document changed while the paste was converted", async () => {
        harness.mustSignIn = false;

        renderComposer();

        const instance = editorWith([chip], false);

        pasteFormatted();
        // The chip put back meanwhile: the same text in a new document.
        instance.view.dispatch(instance.state.tr.replaceWith(0, instance.state.doc.content.size, instance.schema.nodeFromJSON(chip)));

        await waitFor(() => {
            expect(instance.state.doc.lastChild?.textContent).toBe("**bold** text");
        });
        expect(instance.state.doc.firstChild?.type.name).toBe("quoteChip");
        expect(instance.state.doc.childCount).toBe(2);
    });
});

describe("ComposerInput while the connection is down", () => {
    beforeEach(() => {
        harness.mustSignIn = false;
        useChatUIStore.getState().setComposerText("a follow-up");
    });

    afterEach(() => {
        harness.isStreaming = false;
        harness.threadId = undefined;
        harness.view = "online";
        usePromptQueueStore.setState({ queues: {} });
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        vi.clearAllMocks();
    });

    it("keeps the draft when the browser is offline", async () => {
        const user = userEvent.setup();

        harness.view = "offline";
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("a follow-up");
    });

    it("sends while only the live socket reconnects: messages go over HTTP", async () => {
        const user = userEvent.setup();

        harness.view = "reconnecting";
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(harness.sendMessage).toHaveBeenCalledWith("a follow-up", [], { draftFrom: undefined });
    });

    it("queues a follow-up while another send in the thread has begun, and does not send it beside that one", async () => {
        const user = userEvent.setup();

        harness.threadId = "thread-1";
        markSendStarting("thread-1");

        try {
            renderComposer();
            await user.click(screen.getByRole("button", { name: "Send message" }));
        } finally {
            clearSendStarting("thread-1");
        }

        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues["thread-1"]?.items.map((item: QueuedChatPrompt) => item.text)).toStrictEqual(["a follow-up"]);
    });

    it("queues a follow-up offline while a reply streams", async () => {
        const user = userEvent.setup();

        harness.view = "offline";
        harness.isStreaming = true;
        harness.threadId = "thread-1";
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues["thread-1"]?.items.map((item: QueuedChatPrompt) => item.text)).toStrictEqual(["a follow-up"]);
    });
});

describe("ComposerInput follow-up steer default", () => {
    beforeEach(() => {
        harness.mustSignIn = false;
        harness.isStreaming = true;
        harness.sseStreamState = "stream-1";
        harness.takesTeammates = false;
        harness.threadId = "thread-1";
        harness.runner = { groups: { turns: { followUp: { kind: "steer" } } } };
        usePromptQueueStore.setState({ offlineHolds: {}, queues: {} });
        useChatUIStore.getState().setComposerText("a follow-up");
    });

    afterEach(() => {
        harness.followUpSteer = false;
        harness.isStreaming = false;
        harness.runner = null;
        harness.sseStreamState = null;
        harness.threadId = undefined;
        useChatUIStore.getState().clearComposer();
        vi.clearAllMocks();
    });

    it("steers a text-only follow-up into the reply when the person's default is on", async () => {
        const user = userEvent.setup();

        harness.followUpSteer = true;
        // The run answers a steer after network time; once it has, the mark is no longer pending.
        harness.mutate.mockImplementationOnce(() => new Promise(() => {}));

        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(harness.sendMessage).not.toHaveBeenCalled();

        const items = usePromptQueueStore.getState().queues["thread-1"]?.items ?? [];

        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ steer: { pending: true, streamId: "stream-1" }, text: "a follow-up" });
    });

    it("proposes a follow-up to the owner of someone else's reply instead of steering it", async () => {
        const user = userEvent.setup();

        harness.followUpSteer = true;
        harness.takesTeammates = true;

        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(harness.propose).toHaveBeenCalledWith(expect.objectContaining({ streamId: "stream-1", text: "a follow-up" }));
        expect(harness.mutate).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues["thread-1"]?.items[0]).toMatchObject({ steer: { teammate: true } });
    });

    it("queues the follow-up as before when the person's default is off", async () => {
        const user = userEvent.setup();

        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(harness.sendMessage).not.toHaveBeenCalled();

        const items = usePromptQueueStore.getState().queues["thread-1"]?.items ?? [];

        expect(items).toHaveLength(1);
        expect(items[0]?.steer).toBeUndefined();
        expect(items[0]?.text).toBe("a follow-up");
    });

    it("keeps the queue button a queue even when the person's default is on", async () => {
        const user = userEvent.setup();

        harness.followUpSteer = true;

        renderComposer();
        await user.click(screen.getByRole("button", { name: "Queue message" }));

        const items = usePromptQueueStore.getState().queues["thread-1"]?.items ?? [];

        expect(items).toHaveLength(1);
        expect(items[0]?.steer).toBeUndefined();
        expect(items[0]?.text).toBe("a follow-up");
    });

    it("queues a follow-up that carries a reference, so the reference is not dropped by a steer", async () => {
        const user = userEvent.setup();

        harness.followUpSteer = true;
        useChatUIStore.setState({ attachedReferences: [{ id: "ref-1" }] as never });

        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send message" }));

        const items = usePromptQueueStore.getState().queues["thread-1"]?.items ?? [];

        expect(items).toHaveLength(1);
        expect(items[0]?.steer).toBeUndefined();
        expect(items[0]?.references).toHaveLength(1);
        useChatUIStore.setState({ attachedReferences: [] });
    });

    it("queues a guest's follow-up under invite-only, even when the default is on", async () => {
        const user = userEvent.setup();

        harness.followUpSteer = true;
        harness.mustSignIn = true;

        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send message" }));

        const items = usePromptQueueStore.getState().queues["thread-1"]?.items ?? [];

        expect(items).toHaveLength(1);
        expect(items[0]?.steer).toBeUndefined();
    });
});

describe("ComposerInput fix prompts from the pull request chip", () => {
    beforeEach(() => {
        harness.mustSignIn = false;
        harness.threadId = "thread-1";
        // The thread's stored draft is back: the composer takes prompts from then on.
        setDraftBound("thread-1", true);
        useChatUIStore.getState().setComposerText("");
    });

    afterEach(() => {
        useChatUIStore.getState().clearComposer();
        harness.threadId = undefined;
        useModelStore.setState({ comparisonMode: false, selectedModelsForComparison: [] });
        vi.clearAllMocks();
    });

    it("puts a prompt for its thread into the thread composer, not sent", () => {
        renderComposer();
        act(() => {
            prefillComposer("thread-1", "Fix checks on octo/hello#7");
        });

        expect(useChatUIStore.getState().composerText).toContain("Fix checks on octo/hello#7");
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("puts a prompt for its thread into a comparison parent's shared composer, not sent", () => {
        const onSubmitOverride = vi.fn(async () => undefined);

        renderComposer({ onSubmitOverride });
        act(() => {
            prefillComposer("thread-1", "Resolve conflicts with main");
        });

        expect(useChatUIStore.getState().composerText).toContain("Resolve conflicts with main");
        expect(onSubmitOverride).not.toHaveBeenCalled();
    });

    it("holds a prompt from a comparison parent's shared composer until the thread's stored draft is back", () => {
        setDraftBound("thread-1", false);
        renderComposer({ onSubmitOverride: vi.fn(async () => undefined) });
        act(() => {
            prefillComposer("thread-1", "Resolve conflicts with main");
        });

        // Text in the composer now would keep the saved draft out, and be stored in its place.
        expect(useChatUIStore.getState().composerText).toBe("");

        act(() => {
            setDraftBound("thread-1", true);
        });

        expect(useChatUIStore.getState().composerText).toContain("Resolve conflicts with main");
    });

    it("leaves a prompt for another thread alone", () => {
        renderComposer({ onSubmitOverride: vi.fn(async () => undefined) });
        act(() => {
            prefillComposer("thread-2", "Address review");
        });

        expect(useChatUIStore.getState().composerText).toBe("");
    });

    it("marks a fix prompt as not typed, since it quotes the host", () => {
        renderComposer();
        act(() => {
            prefillComposer("thread-1", "Fix checks on octo/hello#7");
        });

        expect(useChatUIStore.getState().composerDraftFrom).toBe("suggestion");
    });

    it("keeps a fix prompt that arrived while a comparison send ran, and drops only the sent text", async () => {
        const user = userEvent.setup();

        let finish: () => void = () => {};
        const onSubmitOverride = vi.fn(
            async () =>
                await new Promise<undefined>((resolve) => {
                    finish = () => resolve(undefined);
                }),
        );

        useChatUIStore.getState().setComposerText("compare these");
        renderComposer({ onSubmitOverride });
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(onSubmitOverride).toHaveBeenCalledWith("compare these", [], undefined);

        act(() => {
            prefillComposer("thread-1", "Resolve conflicts with main");
        });
        await act(async () => {
            finish();
        });

        expect(useChatUIStore.getState().composerText).toBe("Resolve conflicts with main");
    });

    it("drops the sent text and files when the sent text ended in a space and a fix prompt arrived", async () => {
        const user = userEvent.setup();

        let finish: () => void = () => {};
        const onSubmitOverride = vi.fn(
            async () =>
                await new Promise<undefined>((resolve) => {
                    finish = () => resolve(undefined);
                }),
        );

        useChatUIStore.getState().setComposerText("compare these ");
        useChatUIStore.setState({
            composerAttachments: [{ file: new File(["x"], "notes.txt"), id: "file-1", name: "notes.txt", status: "complete", type: "document" }],
        });
        renderComposer({ onSubmitOverride });
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(onSubmitOverride).toHaveBeenCalledWith("compare these ", expect.any(Array), undefined);

        act(() => {
            prefillComposer("thread-1", "Resolve conflicts with main");
        });
        await act(async () => {
            finish();
        });

        expect(useChatUIStore.getState().composerText).toBe("Resolve conflicts with main");
        expect(useChatUIStore.getState().composerAttachments).toStrictEqual([]);
    });

    it("adds a moved answer only once a comparison send has ended, so editing the draft meanwhile does not drop it", async () => {
        const user = userEvent.setup();

        let finish: () => void = () => {};
        const onSubmitOverride = vi.fn(
            async () =>
                await new Promise<undefined>((resolve) => {
                    finish = () => resolve(undefined);
                }),
        );

        useModelStore.setState({ selectedModelThreadId: "thread-1" });
        useChatUIStore.getState().setComposerText("compare these");
        renderComposer({ onSubmitOverride });
        await user.click(screen.getByRole("button", { name: "Send message" }));

        appendToComposerFor(
            "thread-1",
            {
                attachments: [{ file: new File([], "plan.pdf"), fileId: "file-2", id: "moved", name: "plan.pdf", status: "complete", type: "document" }],
                text: "recovered",
            },
            { isStillWanted: () => true, onAdded: vi.fn(), userId: "user-1" },
        );
        await act(async () => {
            await vi.dynamicImportSettled();
        });

        act(() => {
            useChatUIStore.getState().setComposerText("something else");
        });
        await act(async () => {
            finish();
        });

        expect(useChatUIStore.getState().composerText).toBe("recovered");
        expect(useChatUIStore.getState().composerAttachments).toMatchObject([{ id: "moved" }]);
        useModelStore.setState({ selectedModelThreadId: undefined });
    });

    it("counts a first comparison send as starting until it ends", async () => {
        const user = userEvent.setup();

        let finish: () => void = () => {};

        harness.sendComparisonMessage.mockImplementationOnce(
            async () =>
                await new Promise<undefined>((resolve) => {
                    finish = () => resolve(undefined);
                }),
        );
        useModelStore.setState({ comparisonMode: true, selectedModelsForComparison: ["model-a", "model-b"] as never });
        useChatUIStore.getState().setComposerText("compare these");
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(harness.sendComparisonMessage).toHaveBeenCalledOnce();
        expect(isSendStarting("thread-1")).toBe(true);

        await act(async () => {
            finish();
        });

        expect(isSendStarting("thread-1")).toBe(false);
    });

    it("keeps the whole draft when a comparison send did not reach every model, and clears it once one does", async () => {
        const user = userEvent.setup();

        const file = { file: new File(["x"], "notes.txt"), fileId: "file-1", id: "file-1", name: "notes.txt", status: "complete", type: "document" } as const;
        const reference = { id: "ref-1", mimeType: "image/png", url: "https://example.test/ref.png" };
        const onSubmitOverride = vi.fn(async () => true).mockResolvedValueOnce(false);

        useChatUIStore.getState().setComposerText("compare these");
        useChatUIStore.setState({ attachedReferences: [reference], composerAttachments: [file] });
        renderComposer({ onSubmitOverride });
        await user.click(screen.getByRole("button", { name: "Send message" }));
        // The refused send has settled once the starting mark is gone.
        await waitFor(() => {
            expect(isSendStarting(fanOutKeyOf("thread-1"))).toBe(false);
        });

        expect(onSubmitOverride).toHaveBeenCalledOnce();
        expect(useChatUIStore.getState().composerText).toBe("compare these");
        expect(useChatUIStore.getState().composerAttachments).toStrictEqual([file]);
        expect(useChatUIStore.getState().attachedReferences).toStrictEqual([reference]);
        expect(useChatUIStore.getState().isSubmitting).toBe(false);

        // Nothing holds the next press back, and a send every model took clears the draft.
        await user.click(screen.getByRole("button", { name: "Send message" }));
        await waitFor(() => {
            expect(useChatUIStore.getState().composerText).toBe("");
        });
        expect(useChatUIStore.getState().composerAttachments).toStrictEqual([]);
        expect(useChatUIStore.getState().attachedReferences).toStrictEqual([]);
    });

    it("adds a prompt quoting hidden characters once, also on a second click", () => {
        renderComposer();
        act(() => {
            prefillComposer("thread-1", "Fix checks\u{200B} on octo/hello#7");
        });
        act(() => {
            prefillComposer("thread-1", "Fix checks\u{200B} on octo/hello#7");
        });

        expect(useChatUIStore.getState().composerText).toBe("Fix checks on octo/hello#7");
    });

    it("empties a draft edited while its comparison send ran, so the sent message does not stay to go out twice", async () => {
        const user = userEvent.setup();

        let finish: () => void = () => {};
        const onSubmitOverride = vi.fn(
            async () =>
                await new Promise<undefined>((resolve) => {
                    finish = () => resolve(undefined);
                }),
        );

        useChatUIStore.getState().setComposerText("compare these");
        renderComposer({ onSubmitOverride });
        await user.click(screen.getByRole("button", { name: "Send message" }));
        act(() => {
            useChatUIStore.getState().setComposerText("compare those");
        });
        await act(async () => {
            finish();
        });

        expect(useChatUIStore.getState().composerText).toBe("");
    });

    it("keeps a fix prompt that arrived after the draft was edited during its comparison send, and drops the edit", async () => {
        const user = userEvent.setup();

        let finish: () => void = () => {};
        const onSubmitOverride = vi.fn(
            async () =>
                await new Promise<undefined>((resolve) => {
                    finish = () => resolve(undefined);
                }),
        );

        useChatUIStore.getState().setComposerText("compare these");
        renderComposer({ onSubmitOverride });
        await user.click(screen.getByRole("button", { name: "Send message" }));
        act(() => {
            useChatUIStore.getState().setComposerText("compare those");
        });
        act(() => {
            prefillComposer("thread-1", "Resolve conflicts with main");
        });
        await act(async () => {
            finish();
        });

        expect(useChatUIStore.getState().composerText).toBe("Resolve conflicts with main");
        expect(useChatUIStore.getState().composerDraftFrom).toBe("suggestion");
    });

    it("still empties the draft after a comparison send when nothing joined it", async () => {
        const user = userEvent.setup();

        const onSubmitOverride = vi.fn(async () => undefined);

        useChatUIStore.getState().setComposerText("compare these");
        renderComposer({ onSubmitOverride });
        await user.click(screen.getByRole("button", { name: "Send message" }));

        await waitFor(() => {
            expect(useChatUIStore.getState().composerText).toBe("");
        });
    });
});

describe("ComposerInput and the draft's not-typed mark", () => {
    beforeEach(() => {
        harness.mustSignIn = false;
    });

    afterEach(() => {
        harness.isStreaming = false;
        harness.pending = undefined;
        harness.runner = null;
        harness.sseStreamState = null;
        harness.threadId = undefined;
        usePromptQueueStore.setState({ queues: {} });
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        vi.clearAllMocks();
    });

    it("sends a marked draft with its mark, also once edited", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText("ok");
        useChatUIStore.getState().setComposerDraftFrom("promptLink");
        useChatUIStore.getState().setComposerText("ok, and book it");
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(harness.sendMessage).toHaveBeenCalledWith("ok, and book it", [], { draftFrom: "promptLink" });
    });

    it("queues a marked draft with its mark", async () => {
        const user = userEvent.setup();

        harness.isStreaming = true;
        harness.threadId = "thread-1";
        useChatUIStore.getState().setComposerText("a colleague's prompt");
        useChatUIStore.getState().setComposerDraftFrom("sharedPrompt");
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send message" }));

        expect(usePromptQueueStore.getState().queues["thread-1"]?.items[0]).toMatchObject({ draftFrom: "sharedPrompt", text: "a colleague's prompt" });
    });

    it("steers the running reply with the draft's mark, an admin's recalled prompt too", async () => {
        const user = userEvent.setup();

        harness.isStreaming = true;
        harness.runner = { groups: { turns: { followUp: { kind: "steer" } } } };
        harness.sseStreamState = "stream-1";
        harness.threadId = "thread-1";
        useChatUIStore.getState().setComposerText("and pay the bill");
        useChatUIStore.getState().setComposerDraftFrom("impersonated");
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Steer" }));

        await waitFor(() => {
            expect(harness.mutate).toHaveBeenCalledWith(
                expect.objectContaining({ draftFrom: "impersonated", streamId: "stream-1", text: "and pay the bill" }),
                expect.anything(),
            );
        });
    });

    it("sends a message held through sign-in with the mark its draft had", async () => {
        harness.threadId = "thread-1";
        harness.pending = { draftFrom: "sharedPrompt", text: "a colleague's prompt" };
        renderComposer();

        await waitFor(() => {
            expect(harness.sendMessage).toHaveBeenCalledWith("a colleague's prompt", [], { draftFrom: "sharedPrompt" });
        });
    });

    it("sends text the desktop shell hands over (a share, the Quick Composer) as not typed", async () => {
        renderComposer();
        requestComposerSubmit({ text: "typed in the Quick Composer" });

        await waitFor(() => {
            expect(harness.sendMessage).toHaveBeenCalledWith("typed in the Quick Composer", [], { draftFrom: "shellLink" });
        });
    });

    it("marks the draft a marked restore joins, and an unmarked restore that replaces the draft drops the mark", async () => {
        useChatUIStore.getState().setComposerText("my own words");
        renderComposer();
        requestComposerRestore({ append: true, draftFrom: "shellLink", files: [], text: "from a desktop link" });

        await waitFor(() => {
            expect(useChatUIStore.getState()).toMatchObject({ composerDraftFrom: "shellLink", composerText: "my own words\nfrom a desktop link" });
        });

        requestComposerRestore({ files: [], text: "my earlier message" });

        await waitFor(() => {
            expect(useChatUIStore.getState()).toMatchObject({ composerDraftFrom: undefined, composerText: "my earlier message" });
        });
    });
});

/** The router starts a navigation. */
const startNavigation = () => {
    for (const listener of harness.router.listeners) {
        listener();
    }
};

/** A send that resolves when the test says so, to act between the key press and the gateway's answer. */
const deferredSend = () => {
    const held = {} as { promise: Promise<{ refused: boolean; started: boolean }>; resolve: (outcome: { refused: boolean; started: boolean }) => void };

    // The tsconfig lib predates `Promise.withResolvers`.
    held.promise = new Promise((resolve: (outcome: { refused: boolean; started: boolean }) => void) => {
        held.resolve = resolve;
    });

    return held;
};

/** The canvas fields a show records, as the chat UI store holds them now. */
const canvasState = () => {
    const { activeDocumentId, canvasDirty, canvasEditMode, canvasHistoryVersions, canvasThreadId, canvasViewMode, isCanvasOpen, previewFile } =
        useChatUIStore.getState();

    return { activeDocumentId, canvasDirty, canvasEditMode, canvasHistoryVersions, canvasThreadId, canvasViewMode, isCanvasOpen, previewFile };
};

describe("ComposerInput send and next thread", () => {
    beforeEach(() => {
        harness.mustSignIn = false;
        harness.isStreaming = false;
        harness.threadId = "thread-b";
        harness.sseStreamState = null;
        useSidebarThreadOrderStore.getState().setOrder(["thread-a", "thread-b", "thread-c"]);
        useChatUIStore.getState().setComposerText("ship it");
    });

    afterEach(() => {
        // Finish what a test left in flight the way the product does (a later navigation ends a handoff), then require that nothing is
        // left behind: a hold or a subscriber that survives is a leak in the handoff, not something to reset away.
        act(() => {
            startNavigation();
        });
        expect(isComposerAutofocusSuppressed()).toBe(false);
        expect(harness.router.listeners.size).toBe(0);
        harness.threadId = undefined;
        harness.isStreaming = false;
        harness.followUpSteer = false;
        harness.runner = null;
        harness.sseStreamState = null;
        usePromptQueueStore.setState({ queues: {} });
        useUIStateStore.getState().setUserPreferences({ splitViewEnabled: false });
        harness.sendMessage.mockReset();
        harness.sendMessage.mockResolvedValue(undefined);
        useSidebarThreadOrderStore.getState().setOrder([]);
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        vi.clearAllMocks();
    });

    const press = () => fireEvent.click(screen.getByRole("button", { name: "Send and next" }));
    // Awaits the promise the composer got from its last send, so what its outcome did is there to assert straight after.
    const settled = () =>
        act(async () => {
            await harness.sendMessage.mock.results.at(-1)?.value;
            await Promise.resolve();
        });

    it("opens the next thread once the message has gone out", async () => {
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();

        expect(harness.sendMessage).toHaveBeenCalledWith("ship it", [], { draftFrom: undefined });
        await settled();

        expect(harness.navigate).toHaveBeenCalledOnce();
        expect(harness.navigate).toHaveBeenCalledWith({ params: { threadId: "thread-c" }, to: "/chat/$threadId" });
        // Focus follows into the composer of the thread that opened, and not before the route has moved.
        expect(harness.focusComposer).toHaveBeenCalledOnce();
        expect(usePromptQueueStore.getState().queues["thread-b"]).toBeUndefined();
        expect(harness.mutate).not.toHaveBeenCalled();
    });

    it("hands focus over from the element that had it when the key was pressed, not from where it is once the route has moved", async () => {
        const navigation = deferredSend();
        const baseline = document.createElement("button");
        const moved = document.createElement("button");

        document.body.appendChild(baseline);
        document.body.appendChild(moved);
        harness.navigate.mockReturnValueOnce(navigation.promise);
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        baseline.focus();
        press();
        await settled();
        // The route has not changed yet: the handoff has not started, and the old composer's element is not asked to take focus.
        expect(harness.focusComposer).not.toHaveBeenCalled();
        // The person tabs to another control while the navigation is still pending.
        moved.focus();
        await act(async () => {
            navigation.resolve({ refused: false, started: true });
            await Promise.resolve();
        });

        expect(harness.focusComposer).toHaveBeenCalledOnce();
        expect(harness.focusComposer.mock.calls[0]?.[2]).toBe(baseline);
        // The person's own move stands: nothing in the handoff took focus from the control they tabbed to.
        // eslint-disable-next-line testing-library/no-node-access -- where focus is is what is under test
        expect(document.activeElement).toBe(moved);
        baseline.remove();
        moved.remove();
    });

    it("keeps the next thread's composer from autofocusing while the route changes, so the guarded request owns focus", async () => {
        const navigation = deferredSend();

        harness.navigate.mockReturnValueOnce(navigation.promise);
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        expect(isComposerAutofocusSuppressed()).toBe(false);
        press();
        await settled();

        // The route has not committed: a composer that mounts now must not take focus on its own.
        expect(isComposerAutofocusSuppressed()).toBe(true);
        await act(async () => {
            navigation.resolve({ refused: false, started: true });
            await Promise.resolve();
        });
        expect(isComposerAutofocusSuppressed()).toBe(true);
        // The handoff releases its own hold: a later navigation ends it, as in the product.
        act(() => {
            startNavigation();
        });
        expect(isComposerAutofocusSuppressed()).toBe(false);
    });

    it("keeps autofocus off however long the next composer takes to mount, then restores it once it has", async () => {
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        vi.useFakeTimers();

        const area = document.createElement("div");

        area.dataset.focusArea = "thread";
        document.body.appendChild(area);

        try {
            // The guarded focus request gave up (the person moved focus): the editor is still loading.
            act(() => {
                harness.focusComposer.mock.calls[0]?.[1]?.(false);
            });
            // Far past the 60 frames the wait once had.
            act(() => {
                vi.advanceTimersByTime(16 * 200);
            });

            expect(isComposerAutofocusSuppressed()).toBe(true);

            const textbox = document.createElement("div");

            textbox.setAttribute("role", "textbox");

            textbox.dataset.focusArea = "composer";
            area.appendChild(textbox);
            act(() => {
                vi.advanceTimersByTime(32);
            });

            expect(isComposerAutofocusSuppressed()).toBe(false);
        } finally {
            area.remove();
            vi.useRealTimers();
        }
    });

    describe("a composer that mounts after the focus request gave up", () => {
        const lateMount = async (moveFocusTo?: HTMLElement) => {
            harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
            renderComposer();
            press();
            await settled();

            vi.useFakeTimers();

            const area = document.createElement("div");
            const textbox = document.createElement("textarea");

            area.dataset.focusArea = "thread";
            textbox.setAttribute("role", "textbox");
            textbox.dataset.focusArea = "composer";
            document.body.appendChild(area);

            try {
                act(() => {
                    harness.focusComposer.mock.calls[0]?.[1]?.(false);
                });
                act(() => {
                    vi.advanceTimersByTime(16 * 200);
                });
                moveFocusTo?.focus();
                area.appendChild(textbox);
                act(() => {
                    vi.advanceTimersByTime(32);
                });

                // eslint-disable-next-line testing-library/no-node-access -- where focus went is what is under test
                return { focused: document.activeElement === textbox, suppressed: isComposerAutofocusSuppressed() };
            } finally {
                area.remove();
                vi.useRealTimers();
            }
        };

        it("takes focus when the person has not moved it", async () => {
            expect(await lateMount()).toStrictEqual({ focused: true, suppressed: false });
        });

        it("leaves focus where the person moved it", async () => {
            const other = document.createElement("button");

            document.body.appendChild(other);

            try {
                expect(await lateMount(other)).toStrictEqual({ focused: false, suppressed: false });
            } finally {
                other.remove();
            }
        });
    });

    it("in the split view, a composer that mounts late takes focus from the pane's focus button, where the view parked it", async () => {
        useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        vi.useFakeTimers();

        const pane = document.createElement("section");
        const parkedButton = document.createElement("button");
        const textbox = document.createElement("textarea");

        pane.dataset.paneThreadId = "thread-c";
        parkedButton.dataset.paneFocus = "";
        textbox.setAttribute("role", "textbox");
        textbox.dataset.focusArea = "composer";
        pane.appendChild(parkedButton);
        document.body.appendChild(pane);

        try {
            act(() => {
                parkedButton.focus();
                harness.focusComposer.mock.calls[0]?.[1]?.(false);
            });
            act(() => {
                vi.advanceTimersByTime(16 * 200);
            });
            pane.appendChild(textbox);
            act(() => {
                vi.advanceTimersByTime(32);
            });

            // eslint-disable-next-line testing-library/no-node-access -- where focus went is what is under test
            expect(document.activeElement).toBe(textbox);
        } finally {
            pane.remove();
            vi.useRealTimers();
        }
    });

    it("in the split view, leaves focus on the pane's focus button when the person tabbed onto it while the composer loaded", async () => {
        useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        vi.useFakeTimers();

        const pane = document.createElement("section");
        const button = document.createElement("button");
        const textbox = document.createElement("textarea");

        pane.dataset.paneThreadId = "thread-c";
        button.dataset.paneFocus = "";
        textbox.setAttribute("role", "textbox");
        textbox.dataset.focusArea = "composer";
        pane.appendChild(button);
        document.body.appendChild(pane);

        try {
            act(() => {
                harness.focusComposer.mock.calls[0]?.[1]?.(false);
            });
            // The person presses Tab and lands on the button.
            act(() => {
                document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
                button.focus();
            });
            act(() => {
                vi.advanceTimersByTime(16 * 200);
            });
            pane.appendChild(textbox);
            act(() => {
                vi.advanceTimersByTime(32);
            });

            // eslint-disable-next-line testing-library/no-node-access -- where focus went is what is under test
            expect(document.activeElement).toBe(button);
        } finally {
            pane.remove();
            vi.useRealTimers();
        }
    });

    it("stops the focus retry and leaves focus alone once the person has moved it with the keyboard, even if it ends on the page", async () => {
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        const cancelFocus = harness.focusComposer.mock.results[0]?.value as ReturnType<typeof vi.fn>;

        vi.useFakeTimers();

        const area = document.createElement("div");
        const other = document.createElement("button");
        const textbox = document.createElement("textarea");

        area.dataset.focusArea = "thread";
        textbox.setAttribute("role", "textbox");
        textbox.dataset.focusArea = "composer";
        document.body.appendChild(other);
        document.body.appendChild(area);

        try {
            // The person tabs to a sidebar control, then away again: focus is back on the page, where a late editor would take it.
            act(() => {
                document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
                other.focus();
                other.blur();
            });
            expect(cancelFocus).toHaveBeenCalledOnce();
            area.appendChild(textbox);
            act(() => {
                vi.advanceTimersByTime(32);
            });

            // eslint-disable-next-line testing-library/no-node-access -- where focus went is what is under test
            expect(document.activeElement).not.toBe(textbox);
            // The cancelled retry still lets autofocus come back once the composer is there.
            expect(isComposerAutofocusSuppressed()).toBe(false);
        } finally {
            area.remove();
            other.remove();
            vi.useRealTimers();
        }
    });

    it("does not start the focus retry when the person pressed a key while the navigation was pending, and still lifts the hold when the composer mounts", async () => {
        const navigation = deferredSend();

        harness.navigate.mockReturnValueOnce(navigation.promise);
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        const area = document.createElement("div");
        const textbox = document.createElement("textarea");

        area.dataset.focusArea = "thread";
        textbox.setAttribute("role", "textbox");
        textbox.dataset.focusArea = "composer";
        document.body.appendChild(area);

        vi.useFakeTimers();

        try {
            // The person tabs somewhere while the route is still changing.
            act(() => {
                document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
            });
            await act(async () => {
                navigation.resolve({ refused: false, started: true });
                await Promise.resolve();
            });

            expect(harness.focusComposer).not.toHaveBeenCalled();
            expect(isComposerAutofocusSuppressed()).toBe(true);
            area.appendChild(textbox);
            act(() => {
                vi.advanceTimersByTime(32);
            });

            // eslint-disable-next-line testing-library/no-node-access -- where focus went is what is under test
            expect(document.activeElement).not.toBe(textbox);
            expect(isComposerAutofocusSuppressed()).toBe(false);
        } finally {
            area.remove();
            vi.useRealTimers();
        }
    });

    it("does not take a textbox of the canvas beside the chat for the next composer", async () => {
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        vi.useFakeTimers();

        const area = document.createElement("div");
        const canvasEditor = document.createElement("div");
        const composer = document.createElement("textarea");

        area.dataset.focusArea = "thread";
        canvasEditor.setAttribute("role", "textbox");
        canvasEditor.tabIndex = 0;
        composer.dataset.focusArea = "composer";
        area.appendChild(canvasEditor);
        document.body.appendChild(area);

        try {
            act(() => {
                harness.focusComposer.mock.calls[0]?.[1]?.(false);
            });
            act(() => {
                vi.advanceTimersByTime(16 * 20);
            });

            // Only the canvas's editor is there: the chat's composer has not mounted, so autofocus stays off and focus is not taken.
            expect(isComposerAutofocusSuppressed()).toBe(true);
            // eslint-disable-next-line testing-library/no-node-access -- where focus went is what is under test
            expect(document.activeElement).not.toBe(canvasEditor);

            area.appendChild(composer);
            act(() => {
                vi.advanceTimersByTime(32);
            });

            expect(isComposerAutofocusSuppressed()).toBe(false);
            // eslint-disable-next-line testing-library/no-node-access -- where focus went is what is under test
            expect(document.activeElement).toBe(composer);
        } finally {
            area.remove();
            vi.useRealTimers();
        }
    });

    it("moves focus to the Unlock button when the destination is a locked chat, which has no composer", async () => {
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        vi.useFakeTimers();

        const area = document.createElement("div");
        const unlock = document.createElement("button");

        area.dataset.focusArea = "thread";
        unlock.dataset.focusFallback = "";
        area.appendChild(unlock);
        document.body.appendChild(area);

        try {
            // The guarded request found no composer within its frames and gave up; the sending editor is gone, so focus is on the page.
            act(() => {
                harness.focusComposer.mock.calls[0]?.[1]?.(false);
            });
            act(() => {
                vi.advanceTimersByTime(32);
            });

            // eslint-disable-next-line testing-library/no-node-access -- where focus went is what is under test
            expect(document.activeElement).toBe(unlock);
            expect(isComposerAutofocusSuppressed()).toBe(false);
        } finally {
            area.remove();
            vi.useRealTimers();
        }
    });

    it("moves focus to the Unlock button of a route-level locked gate, which replaces the thread area", async () => {
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        vi.useFakeTimers();

        const gate = document.createElement("section");
        const unlock = document.createElement("button");

        gate.dataset.lockedGate = "";
        unlock.dataset.focusFallback = "";
        gate.appendChild(unlock);
        document.body.appendChild(gate);

        try {
            act(() => {
                harness.focusComposer.mock.calls[0]?.[1]?.(false);
            });
            act(() => {
                vi.advanceTimersByTime(32);
            });

            // eslint-disable-next-line testing-library/no-node-access -- where focus went is what is under test
            expect(document.activeElement).toBe(unlock);
        } finally {
            gate.remove();
            vi.useRealTimers();
        }
    });

    it("in the split view, moves focus to the Unlock button when a route-level lock replaced the panes, not one in another pane", async () => {
        useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        vi.useFakeTimers();

        const otherPane = document.createElement("section");
        const otherGate = document.createElement("section");
        const otherUnlock = document.createElement("button");
        const gate = document.createElement("section");
        const unlock = document.createElement("button");

        otherPane.dataset.paneThreadId = "thread-z";
        otherGate.dataset.lockedGate = "";
        otherUnlock.dataset.focusFallback = "";
        otherGate.appendChild(otherUnlock);
        otherPane.appendChild(otherGate);
        gate.dataset.lockedGate = "";
        unlock.dataset.focusFallback = "";
        gate.appendChild(unlock);
        document.body.appendChild(otherPane);
        document.body.appendChild(gate);

        try {
            act(() => {
                harness.focusComposer.mock.calls[0]?.[1]?.(false);
            });
            act(() => {
                vi.advanceTimersByTime(32);
            });

            // eslint-disable-next-line testing-library/no-node-access -- where focus went is what is under test
            expect(document.activeElement).toBe(unlock);
        } finally {
            otherPane.remove();
            gate.remove();
            vi.useRealTimers();
        }
    });

    it("moves focus to the fallback of an ended chat, whose composer is disabled and cannot take it", async () => {
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        vi.useFakeTimers();

        const area = document.createElement("div");
        const disabledBox = document.createElement("textarea");
        const note = document.createElement("p");

        area.dataset.focusArea = "thread";
        disabledBox.setAttribute("role", "textbox");
        disabledBox.dataset.focusArea = "composer";
        disabledBox.disabled = true;
        note.dataset.focusFallback = "";
        note.tabIndex = -1;
        area.appendChild(disabledBox);
        area.appendChild(note);
        document.body.appendChild(area);

        try {
            act(() => {
                harness.focusComposer.mock.calls[0]?.[1]?.(false);
            });
            act(() => {
                vi.advanceTimersByTime(32);
            });

            // eslint-disable-next-line testing-library/no-node-access -- where focus went is what is under test
            expect(document.activeElement).toBe(note);
        } finally {
            area.remove();
            vi.useRealTimers();
        }
    });

    it("stops waiting for a composer that never mounts, and brings autofocus back", async () => {
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        vi.useFakeTimers();

        try {
            act(() => {
                harness.focusComposer.mock.calls[0]?.[1]?.(false);
            });
            act(() => {
                vi.advanceTimersByTime(60_000);
            });

            expect(isComposerAutofocusSuppressed()).toBe(false);
            expect(harness.router.listeners.size).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it("in the split view, a hidden editor in the sending pane is not the next composer and does not release autofocus", async () => {
        useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        const pane = (threadId: string) => {
            const element = document.createElement("section");
            const textbox = document.createElement("textarea");

            element.dataset.paneThreadId = threadId;
            textbox.setAttribute("role", "textbox");
            textbox.dataset.focusArea = "composer";
            element.appendChild(textbox);
            document.body.appendChild(element);

            return { element, textbox };
        };
        const sending = pane("thread-b");

        vi.useFakeTimers();

        let destination: ReturnType<typeof pane> | undefined;

        try {
            // The retry looks for the destination's own pane: the sending pane's editor is not it.
            const area = harness.focusComposer.mock.calls[0]?.[0] as { current: HTMLElement | null };

            expect(area.current).toBeNull();
            act(() => {
                harness.focusComposer.mock.calls[0]?.[1]?.(false);
            });
            act(() => {
                vi.advanceTimersByTime(16 * 20);
            });

            expect(isComposerAutofocusSuppressed()).toBe(true);

            destination = pane("thread-c");
            act(() => {
                vi.advanceTimersByTime(32);
            });

            expect(isComposerAutofocusSuppressed()).toBe(false);
        } finally {
            sending.element.remove();
            destination?.element.remove();
            vi.useRealTimers();
        }
    });

    it("leaves autofocus alone when the send stays in the thread", async () => {
        harness.sendMessage.mockResolvedValueOnce({ refused: true, started: false } as never);
        renderComposer();
        press();
        await settled();

        expect(harness.navigate).not.toHaveBeenCalled();
        expect(isComposerAutofocusSuppressed()).toBe(false);
    });

    it("sends and stays when the sidebar publishes no order (it is closed), and moves on again once it does", async () => {
        useSidebarThreadOrderStore.getState().setOrder([]);
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();

        expect(harness.sendMessage).toHaveBeenCalledOnce();
        await settled();
        expect(harness.navigate).not.toHaveBeenCalled();

        useSidebarThreadOrderStore.getState().setOrder(["thread-a", "thread-b", "thread-c"]);
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        useChatUIStore.getState().setIsSubmitting(false);
        useChatUIStore.getState().setComposerText("ship it");
        press();
        await settled();

        expect(harness.navigate).toHaveBeenCalledWith({ params: { threadId: "thread-c" }, to: "/chat/$threadId" });
    });

    it("stops the focus retry and releases autofocus when the person navigates again while the next composer is still loading", async () => {
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        expect(harness.focusComposer).toHaveBeenCalledOnce();

        const cancelFocus = harness.focusComposer.mock.results[0]?.value as ReturnType<typeof vi.fn>;

        expect(cancelFocus).not.toHaveBeenCalled();
        expect(isComposerAutofocusSuppressed()).toBe(true);
        // Browser Back, or another chat: not the command's own navigation, which has already finished.
        act(() => {
            startNavigation();
        });

        expect(cancelFocus).toHaveBeenCalledOnce();
        expect(isComposerAutofocusSuppressed()).toBe(false);
        expect(harness.router.listeners.size).toBe(0);
    });

    it("does not hand focus over when the person navigated again while the command's own navigation was pending", async () => {
        const navigation = deferredSend();

        // The router announces the command's own navigation, as the real one does.
        harness.navigate.mockImplementationOnce(() => {
            startNavigation();

            return navigation.promise;
        });
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();
        // Another navigation starts before the first settles (to /chat, or to this very URL again).
        startNavigation();
        await act(async () => {
            navigation.resolve({ refused: false, started: true });
            await Promise.resolve();
        });

        expect(harness.focusComposer).not.toHaveBeenCalled();
        expect(isComposerAutofocusSuppressed()).toBe(false);
        expect(harness.router.listeners.size).toBe(0);
    });

    it("does not move when the person selected another split pane before the send was acknowledged", async () => {
        const send = deferredSend();

        harness.sendMessage.mockReturnValueOnce(send.promise as never);
        renderComposer();
        press();
        // The URL does not change: the person only moves the live composer to another pane.
        act(() => {
            leaveSplitView(undefined, undefined);
        });
        await act(async () => {
            send.resolve({ refused: false, started: true });
            await send.promise;
        });

        expect(harness.navigate).not.toHaveBeenCalled();
        expect(harness.focusComposer).not.toHaveBeenCalled();
        expect(harness.router.listeners.size).toBe(0);
    });

    it("opens the new-chat view after the last thread", async () => {
        harness.threadId = "thread-c";
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();

        await settled();

        expect(harness.navigate).toHaveBeenCalledWith({ search: {}, to: "/chat" });
    });

    it("stays when the send was held for sign-in or refused", async () => {
        harness.sendMessage.mockResolvedValueOnce({ refused: false, signIn: true, started: false } as never);
        renderComposer();
        press();

        expect(harness.sendMessage).toHaveBeenCalledOnce();
        await settled();
        harness.sendMessage.mockResolvedValueOnce({ refused: true, started: false } as never);
        useChatUIStore.getState().setIsSubmitting(false);
        useChatUIStore.getState().setComposerText("ship it");
        press();

        expect(harness.sendMessage).toHaveBeenCalledTimes(2);
        // The decision is made once the send resolves: let that settle before asserting nothing moved.
        await settled();
        expect(harness.navigate).not.toHaveBeenCalled();
    });

    it("moves to the thread that was next when the key was pressed, though the sidebar re-sorts while the send runs", async () => {
        const send = deferredSend();

        harness.sendMessage.mockReturnValueOnce(send.promise as never);
        renderComposer();
        press();
        act(() => {
            useSidebarThreadOrderStore.getState().setOrder(["thread-a", "thread-b", "thread-x", "thread-c"]);
        });
        await act(async () => {
            send.resolve({ refused: false, started: true });
            await send.promise;
        });

        expect(harness.navigate).toHaveBeenCalledOnce();
        expect(harness.navigate).toHaveBeenCalledWith({ params: { threadId: "thread-c" }, to: "/chat/$threadId" });
    });

    it("does not move when the person started navigating elsewhere before the send resolved", async () => {
        const send = deferredSend();

        harness.sendMessage.mockReturnValueOnce(send.promise as never);
        renderComposer();
        press();
        // The route has not committed: this composer still shows thread-b and is mounted.
        startNavigation();
        await act(async () => {
            send.resolve({ refused: false, started: true });
            await send.promise;
        });

        expect(harness.navigate).not.toHaveBeenCalled();
    });

    it("does not move when a navigation started and returned to this chat before the send resolved", async () => {
        const send = deferredSend();

        harness.sendMessage.mockReturnValueOnce(send.promise as never);
        renderComposer();
        press();
        // Away and back: two navigations start, and the second returns to the URL the key was pressed on. This composer stays mounted on
        // thread-b throughout, so only the watch can tell the person navigated.
        startNavigation();
        startNavigation();
        await act(async () => {
            send.resolve({ refused: false, started: true });
            await send.promise;
        });

        expect(harness.navigate).not.toHaveBeenCalled();
    });

    it("does not move when the person left the chat and came back before the send resolved", async () => {
        const send = deferredSend();
        const element = (placeholder: string) => (
            <QueryClientProvider client={new QueryClient()}>
                <ComposerInput placeholder={placeholder} />
            </QueryClientProvider>
        );

        harness.sendMessage.mockReturnValueOnce(send.promise as never);

        const { rerender } = render(element("one"));

        press();
        harness.threadId = "thread-z";
        rerender(element("two"));
        harness.threadId = "thread-b";
        rerender(element("three"));
        await act(async () => {
            send.resolve({ refused: false, started: true });
            await send.promise;
        });

        expect(harness.navigate).not.toHaveBeenCalled();
    });

    it("stays and sends when the thread is not in the sidebar list", async () => {
        useSidebarThreadOrderStore.getState().setOrder(["thread-a"]);
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();

        expect(harness.sendMessage).toHaveBeenCalledOnce();
        await settled();

        expect(harness.navigate).not.toHaveBeenCalled();
    });

    it("does not advance when a follow-up was queued before the first send was acknowledged", async () => {
        const send = deferredSend();

        harness.sendMessage.mockReturnValueOnce(send.promise as never);
        renderComposer();
        press();
        expect(harness.sendMessage).toHaveBeenCalledOnce();

        // The gateway has not answered yet: the send is still starting, and the person queues a follow-up with the same key.
        markSendStarting("thread-b");
        // The real `sendMessage` has cleared the submitting flag by now; the mock does not.
        useChatUIStore.getState().setIsSubmitting(false);
        useChatUIStore.getState().setComposerText("and this too");

        try {
            press();
            await act(async () => {
                send.resolve({ refused: false, started: true });
                await send.promise;
            });

            expect(harness.sendMessage).toHaveBeenCalledOnce();
            expect(usePromptQueueStore.getState().queues["thread-b"]?.items[0]).toMatchObject({ text: "and this too" });
            expect(harness.navigate).not.toHaveBeenCalled();
            expect(harness.router.listeners.size).toBe(0);
        } finally {
            clearSendStarting("thread-b");
        }
    });

    it("still hands off from the earlier send when a later press has an empty draft and sends nothing", async () => {
        const send = deferredSend();

        harness.sendMessage.mockReturnValueOnce(send.promise as never);
        renderComposer();
        press();
        markSendStarting("thread-b");
        // The first press took the draft; this one finds none.
        useChatUIStore.getState().setComposerText("");

        try {
            press();
            await act(async () => {
                send.resolve({ refused: false, started: true });
                await send.promise;
            });

            expect(harness.sendMessage).toHaveBeenCalledOnce();
            expect(harness.navigate).toHaveBeenCalledWith({ params: { threadId: "thread-c" }, to: "/chat/$threadId" });
        } finally {
            clearSendStarting("thread-b");
        }
    });

    it("does not advance when an ordinary send queues a follow-up before the first send was acknowledged", async () => {
        const user = userEvent.setup();

        const send = deferredSend();

        harness.sendMessage.mockReturnValueOnce(send.promise as never);
        renderComposer();
        press();
        markSendStarting("thread-b");
        useChatUIStore.getState().setIsSubmitting(false);
        useChatUIStore.getState().setComposerText("second message");

        try {
            // The person types a second message and presses plain Enter (the send button): the send is still starting, so it queues.
            await user.click(screen.getByRole("button", { name: "Send message" }));
            expect(usePromptQueueStore.getState().queues["thread-b"]?.items[0]).toMatchObject({ text: "second message" });
            await act(async () => {
                send.resolve({ refused: false, started: true });
                await send.promise;
            });

            expect(harness.navigate).not.toHaveBeenCalled();
        } finally {
            clearSendStarting("thread-b");
        }
    });

    it("queues the draft while a reply is running and stays in the thread", () => {
        harness.isStreaming = true;
        harness.sseStreamState = "stream-1";
        renderComposer();
        press();

        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(harness.navigate).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues["thread-b"]?.items[0]).toMatchObject({ text: "ship it" });
    });

    it("steers the running reply with the draft and stays in the thread", async () => {
        harness.followUpSteer = true;
        harness.isStreaming = true;
        harness.runner = { groups: { turns: { followUp: { kind: "steer" } } } };
        harness.sseStreamState = "stream-1";
        renderComposer();
        press();

        await settled();

        expect(harness.mutate).toHaveBeenCalledWith(expect.objectContaining({ streamId: "stream-1", text: "ship it" }), expect.anything());
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(harness.navigate).not.toHaveBeenCalled();
    });

    it("does nothing for an empty draft, and leaves no navigation listener running", () => {
        useChatUIStore.getState().setComposerText("  ");
        renderComposer();
        press();

        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(harness.navigate).not.toHaveBeenCalled();
        expect(harness.router.listeners.size).toBe(0);
    });

    it("leaves no navigation listener running for a draft that is queued, not sent", () => {
        harness.isStreaming = true;
        harness.sseStreamState = "stream-1";
        renderComposer();
        press();

        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(harness.router.listeners.size).toBe(0);
    });

    it("opens the next thread after the pane is shown when the layout read succeeds", async () => {
        useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        expect(harness.showThreadInSplitView).toHaveBeenCalledWith("thread-c", expect.any(Function));
        expect(harness.navigate).toHaveBeenCalledOnce();
        expect(harness.navigate).toHaveBeenCalledWith({ params: { threadId: "thread-c" }, to: "/chat/$threadId" });
        expect(harness.focusComposer).toHaveBeenCalledOnce();
        // The watch for a later navigation lasts until the next composer has mounted; once it has, no listener is left.
        const area = document.createElement("div");
        const textbox = document.createElement("div");

        area.dataset.paneThreadId = "thread-c";
        textbox.setAttribute("role", "textbox");
        textbox.dataset.focusArea = "composer";
        area.appendChild(textbox);
        document.body.appendChild(area);
        act(() => {
            harness.focusComposer.mock.calls[0]?.[1]?.(true);
        });
        area.remove();
        expect(harness.router.listeners.size).toBe(0);
    });

    it("releases the navigation watch when the send throws, and lets the error go on", () => {
        const failure = new Error("offline");
        let rethrown: unknown;

        // A thenable whose `catch` runs the composer's handler on the spot and keeps what it throws: the error the composer lets go on is
        // asserted here, and no rejected promise is left for the runtime to report as unhandled.
        harness.sendMessage.mockReturnValueOnce({
            catch: (handler: (error: unknown) => unknown) => {
                try {
                    handler(failure);
                } catch (error) {
                    rethrown = error;
                }

                return Promise.resolve({ refused: false, started: false });
            },
        } as never);
        renderComposer();
        press();

        expect(rethrown).toBe(failure);
        expect(harness.router.listeners.size).toBe(0);
        expect(harness.navigate).not.toHaveBeenCalled();
    });

    describe("a navigation the router refuses", () => {
        const selectingPane = () => {
            const box = {} as {
                after: ReturnType<typeof useSplitLayoutStore.getState>["layout"];
                before: ReturnType<typeof useSplitLayoutStore.getState>["layout"];
            };

            harness.showThreadInSplitView.mockImplementationOnce((async () => {
                box.before = useSplitLayoutStore.getState().layout;
                // The command selects the destination pane: the layout is now another object.
                box.after = { ...box.before };
                useSplitLayoutStore.setState({ layout: box.after });

                // The full record the real call returns: the undo reads its canvas and parked-model parts too.
                return {
                    after: box.after,
                    before: box.before,
                    canvas: { ...canvasState() },
                    canvasHandedTo: undefined,
                    canvasLeft: { ...canvasState() },
                    evicted: [],
                    hiddenCanvasOwner: undefined,
                    ownerWasUnlocked: false,
                    parkedModels: new Map(),
                };
            }) as never);

            return box;
        };

        afterEach(() => {
            delete (harness.router as { state?: unknown }).state;
        });

        it("puts the panes back when the navigation throws", async () => {
            const box = selectingPane();

            useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
            harness.navigate.mockRejectedValueOnce(new Error("blocked"));
            harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
            renderComposer();
            press();
            await settled();
            await act(async () => {
                await Promise.resolve();
            });

            expect(useSplitLayoutStore.getState().layout).toBe(box.before);
            expect(harness.focusComposer).not.toHaveBeenCalled();
        });

        it("puts the panes back and lifts the hold when a blocker cancels the navigation, which stays pending and announces nothing", async () => {
            const box = selectingPane();

            useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
            // The update dialog blocks the route change, then resets: the router is idle on the sending chat, and the promise never settles.
            (harness.router as { state?: unknown }).state = { location: { pathname: "/chat/thread-b" }, status: "idle" };
            harness.navigate.mockReturnValueOnce(new Promise(() => {}));
            harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
            // Fake timers from the start: the navigation watch begins polling as soon as the key is pressed.
            vi.useFakeTimers();
            renderComposer();
            press();

            try {
                await settled();
                await act(async () => {
                    await vi.advanceTimersByTimeAsync(1500);
                });

                expect(useSplitLayoutStore.getState().layout).toBe(box.before);
                expect(harness.focusComposer).not.toHaveBeenCalled();
                expect(isComposerAutofocusSuppressed()).toBe(false);
            } finally {
                vi.useRealTimers();
            }
        });

        it("puts the panes back and lifts the hold when a blocker cancels a move to the chat the address bar already shows", async () => {
            const box = selectingPane();

            useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
            // In the split view the address bar can already name the destination: the router is idle on it, and the promise never settles.
            (harness.router as { state?: unknown }).state = { location: { pathname: "/chat/thread-c" }, status: "idle" };
            harness.navigate.mockReturnValueOnce(new Promise(() => {}));
            harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
            // Fake timers from the start: the navigation watch begins polling as soon as the key is pressed.
            vi.useFakeTimers();
            renderComposer();
            press();

            try {
                await settled();
                await act(async () => {
                    await vi.advanceTimersByTimeAsync(1500);
                });

                expect(useSplitLayoutStore.getState().layout).toBe(box.before);
                expect(harness.focusComposer).not.toHaveBeenCalled();
                expect(isComposerAutofocusSuppressed()).toBe(false);
            } finally {
                vi.useRealTimers();
            }
        });

        it("leaves a change the person made while the navigation was pending, and still refuses", async () => {
            const box = selectingPane();
            const navigation = {} as { promise: Promise<never>; reject: (error: Error) => void };

            // The tsconfig lib predates `Promise.withResolvers`.
            navigation.promise = new Promise<never>((_resolve, reject) => {
                navigation.reject = reject;
            });
            useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
            harness.navigate.mockReturnValueOnce(navigation.promise);
            harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
            renderComposer();
            press();
            await settled();
            // The person closes an inactive tab while the route change is pending: the layout is theirs now.
            const closedByPerson = { ...box.after };

            act(() => {
                useSplitLayoutStore.setState({ layout: closedByPerson });
            });
            // The router then refuses the move.
            await act(async () => {
                navigation.reject(new Error("blocked"));
                await navigation.promise.catch(() => undefined);
                await Promise.resolve();
            });

            expect(useSplitLayoutStore.getState().layout).toBe(closedByPerson);
            expect(harness.focusComposer).not.toHaveBeenCalled();
        });

        it("keeps the new pane once the router lands on the destination", async () => {
            const box = selectingPane();

            useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
            (harness.router as { state?: unknown }).state = { location: { pathname: "/chat/thread-c" } };
            harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
            renderComposer();
            press();
            await settled();
            await act(async () => {
                await Promise.resolve();
            });

            expect(useSplitLayoutStore.getState().layout).not.toBe(box.before);
            expect(harness.focusComposer).toHaveBeenCalledOnce();
        });
    });

    it("hands the layout read an intent that the person's navigation ends", async () => {
        const layout = deferredSend();

        useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
        harness.showThreadInSplitView.mockReturnValueOnce(layout.promise as never);
        harness.sendMessage.mockResolvedValueOnce({ refused: false, started: true } as never);
        renderComposer();
        press();
        await settled();

        const isCurrent = harness.showThreadInSplitView.mock.calls[0]?.[1];

        expect(isCurrent?.()).toBe(true);
        startNavigation();
        expect(isCurrent?.()).toBe(false);
        await act(async () => {
            layout.resolve({ refused: false, started: true });
            await layout.promise;
        });

        expect(harness.navigate).not.toHaveBeenCalled();
        expect(harness.focusComposer).not.toHaveBeenCalled();
        expect(harness.router.listeners.size).toBe(0);
    });

    it("is not offered in a comparison, which fans out to several models and stays a plain send", () => {
        useModelStore.setState({ comparisonMode: true, selectedModelsForComparison: ["model-a", "model-b"] as never });
        renderComposer();

        expect(screen.queryByRole("button", { name: "Send and next" })).toBeNull();
        useModelStore.setState({ comparisonMode: false, selectedModelsForComparison: [] });
    });

    it("is not offered in the new-chat composer", () => {
        harness.threadId = undefined;
        renderComposer();

        expect(screen.queryByRole("button", { name: "Send and next" })).toBeNull();
    });
});

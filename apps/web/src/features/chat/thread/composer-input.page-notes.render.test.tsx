/**
 * The new chat's composer takes the notes on places of a page the desktop app hands over: one picture each, carrying the page's words, and
 * the person's words after what is typed. Nothing is sent by their arriving.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode, Ref } from "react";
import { useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { pageContextOf } from "@/features/chat/core/utils/page-note";
import { samplePageNote } from "@/features/chat/core/utils/page-note.test-kit";
import type { IncomingPageNote, PageNoteResult } from "@/features/chat/core/utils/page-note-requests";
import { requestPageNotes, resetPageNotesForTests } from "@/features/chat/core/utils/page-note-requests";

import type { ComposerInputAreaRef } from "./composer-input-area";

const harness = vi.hoisted(() => {
    return {
        sendMessage: vi.fn(async () => undefined),
        /** What the extraction poll answers for every attachment; `undefined` is a chip still unread. */
        extraction: undefined as { cancellable?: boolean; progress?: { pagesDone: number; pagesTotal: number }; reason?: string; status: string } | undefined,
        isRetrying: false,
        isStopping: false,
        isStreaming: false,
        retryReading: vi.fn(),
        stopFailed: false,
        stopReading: vi.fn(),
        showError: vi.fn(),
        session: { data: { user: { id: "user-1" } } as { user: { id: string } } | null, isPending: false },
        showInfo: vi.fn(),
        upload: vi.fn<(state: { file: File }) => Promise<unknown>>(),
    };
});

vi.mock("@/features/connection/hooks/use-connection", () => {
    return { useConnectionView: () => "online" };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings[0] };
        },
        plural: () => "",
    };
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
        useAuthSession: () => harness.session,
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
        useChatIsRunning: () => false,
        useChatIsStreaming: () => {
            return { isStreaming: harness.isStreaming, sseStreamState: null };
        },
        useChatLunora: () => {
            return {};
        },
        useChatMessages: () => {
            return { isStreaming: false, messages: [], messagesStatus: "loaded" };
        },
        useChatThread: () => {
            return { isNewThread: true, threadId: undefined };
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
    return { default: () => null };
});

// The upload path reads `VITE_LUNORA_URL` at import time, and CI runs without one.
vi.mock("@/lib/auth/server-functions", () => {
    return { default: vi.fn() };
});

vi.mock("@/lib/toast", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/toast")>()), showError: harness.showError, showInfo: harness.showInfo };
});

// Uploads the composer starts itself (a converted text) finish when a test says so.
vi.mock("@/features/chat/core/adapters/lunora-attachment-adapter", async (importOriginal) => {
    const original = await importOriginal<typeof import("@/features/chat/core/adapters/lunora-attachment-adapter")>();

    return {
        ...original,
        createLunoraAttachmentAdapter: () => {
            return { accept: "", add: vi.fn(), remove: vi.fn(), send: vi.fn(), upload: harness.upload };
        },
    };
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
        useCRPC: () => proxy,
        useAction: () => async () => undefined,
        useLunoraActionOptions: () => {
            return { mutationFn: async () => undefined };
        },
    };
});

vi.mock("./use-attachment-extraction", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./use-attachment-extraction")>()),
        useAttachmentExtraction: () => harness.extraction,
        useRetryExtraction: () => {
            return { isPending: harness.isRetrying, retry: harness.retryReading };
        },
        useStopExtraction: () => {
            return { isError: harness.stopFailed, isPending: harness.isStopping, stop: harness.stopReading };
        },
    };
});

vi.mock("./composer-tiptap/use-composer-autocomplete", () => {
    return { default: () => undefined };
});

// The input row stands in with its contract: a send control, and whether a send is waiting on uploads.
const InputArea = ({
    beforeInput,
    isSendWaiting,
    onCancel,
    onSubmit,
    ref,
}: {
    beforeInput?: ReactNode;
    isSendWaiting?: boolean;
    onCancel?: () => void;
    onSubmit: () => void;
    ref?: Ref<ComposerInputAreaRef>;
}) => {
    useImperativeHandle(ref, () => {
        return { blur: () => undefined, focus: () => undefined, getEditor: () => null };
    });

    return (
        <div>
            {beforeInput}
            <output aria-label="Send state">{isSendWaiting ? "waiting" : "ready"}</output>
            <button onClick={onSubmit} type="button">
                Send
            </button>
            <button onClick={onCancel} type="button">
                Stop
            </button>
        </div>
    );
};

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
]) {
    vi.doMock(path, () => {
        return { default: () => null };
    });
}

// The long-text prompt stands in with its contract: a button that converts the draft to a file.
vi.doMock("./composer-long-text-prompt", () => {
    return {
        default: ({ onConvert }: { onConvert: () => void }) => (
            <button onClick={onConvert} type="button">
                Convert
            </button>
        ),
    };
});

const { default: ComposerInput } = await import("./composer-input");

const renderComposer = (props: { disabled?: boolean } = {}) =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ComposerInput {...props} />
        </QueryClientProvider>,
    );

const incoming = (note: string): IncomingPageNote => {
    const { page, spot } = samplePageNote(1);

    return { note, page, picture: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), spot };
};

const handOver = async (notes: IncomingPageNote[] = [incoming("Wrong colour"), incoming("Typo")], accountId = "user-1"): Promise<PageNoteResult> => {
    let answer: PageNoteResult | undefined;

    await act(async () => {
        answer = await requestPageNotes({ accountId, notes, threadId: undefined });
    });

    return answer as PageNoteResult;
};

const draft = () => useChatUIStore.getState();

beforeEach(() => {
    harness.upload.mockImplementation(async ({ file }: { file: File }) => {
        return { file, metadata: { fileId: `file-${file.name}` }, name: file.name };
    });
});

afterEach(() => {
    resetPageNotesForTests();
    useChatUIStore.getState().clearComposer();
    useChatUIStore.getState().setIsSubmitting(false);
    useModelStore.getState().setComposerMode("text", undefined);
    vi.clearAllMocks();
});

describe("the composer taking page notes", () => {
    it("adds a picture with the page's words for each, and the person's words after what is typed, sending nothing", async () => {
        draft().setComposerText("Please fix these");
        renderComposer();

        await expect(handOver()).resolves.toBe("added");

        expect(draft().composerText).toBe("Please fix these\n1. Wrong colour\n2. Typo");
        expect(draft().composerAttachments.map(({ name, pageNote }) => [name, pageNote?.number])).toEqual([
            ["page-note-1.jpg", 1],
            ["page-note-2.jpg", 2],
        ]);
        expect(draft().composerDraftFrom).toBe("shellLink");
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Note 1: button “Place order”" })).toBeTruthy();
    });

    it("shows the page's words when the chip is opened", async () => {
        renderComposer();
        await handOver([incoming("Wrong colour")]);

        await userEvent.click(screen.getByRole("button", { name: "Note 1: button “Place order”" }));

        expect(screen.getByText("From the page https://shop.example/cart")).toBeTruthy();
    });

    it("goes on from the highest number, and removing a picture takes its words from the send", async () => {
        renderComposer();
        await handOver();
        await handOver([incoming("Third")]);

        expect(draft().composerAttachments.map(({ pageNote }) => pageNote?.number)).toEqual([1, 2, 3]);

        draft().removeAttachment(draft().composerAttachments[0]?.id ?? "");

        expect(pageContextOf(draft().composerAttachments)?.text).not.toContain("Picture 1 ");
        expect(pageContextOf(draft().composerAttachments)?.text).toContain("Picture 3 ");
    });

    it("refuses while the chat makes images, and refuses to send one that holds a note once it does", async () => {
        useModelStore.getState().setComposerMode("image", undefined);
        renderComposer();

        await expect(handOver()).resolves.toBe("wrong-mode");
        expect(draft().composerAttachments).toEqual([]);
        expect(draft().composerText).toBe("");

        act(() => useModelStore.getState().setComposerMode("text", undefined));
        await expect(handOver()).resolves.toBe("added");
        act(() => useModelStore.getState().setComposerMode("image", undefined));

        fireEvent.click(screen.getByRole("button", { name: "Send" }));

        await waitFor(() => expect(harness.showInfo).toHaveBeenCalled());
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("refuses in a chat without history, in a composer that cannot be written in, and past 20 files", async () => {
        const view = renderComposer({ disabled: true });

        await expect(handOver()).resolves.toBe("no-box");
        view.unmount();
        renderComposer();

        useModelStore.getState().setPendingSettings({ statelessMode: true });
        await expect(handOver()).resolves.toBe("text-only");
        useModelStore.getState().setPendingSettings({});

        act(() => {
            for (let index = 0; index < 19; index += 1) {
                draft().addAttachment(new File(["x"], `f${String(index)}.txt`));
            }
        });

        await expect(handOver()).resolves.toBe("too-many-files");
        await expect(handOver([incoming("One")])).resolves.toBe("added");
    });

    it("refuses a batch taken under another account, and while a message is edited", async () => {
        renderComposer();

        await expect(handOver(undefined, "user-2")).resolves.toBe("no-box");

        act(() => useChatUIStore.setState({ editingMessageId: "m1" }));
        await expect(handOver()).resolves.toBe("editing");
        act(() => useChatUIStore.setState({ editingMessageId: null }));

        expect(draft().composerAttachments).toEqual([]);
    });
});

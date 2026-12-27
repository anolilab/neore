/**
 * A send pressed while an upload runs waits for it. It goes out once every upload completes, with the finished files.
 * A failed upload stops it with a message, and a file removed while waiting cancels it, so an unfinished attachment is
 * never sent.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode, Ref } from "react";
import { useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";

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

/** A file in the draft at the given upload status, as the composer's upload handler leaves it. */
const addUpload = (status: "error" | "uploading"): string => {
    const { addAttachment, updateAttachment } = useChatUIStore.getState();
    const id = addAttachment(new File(["notes"], "notes.txt", { type: "text/plain" }));

    updateAttachment(id, { error: status === "error" ? "boom" : undefined, status });

    return id;
};

const pressSend = () => {
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
};

const sendState = () => screen.getByLabelText("Send state").textContent;

const editedMessage = "Your message changed while the uploads ran, so it was not sent. Press send to send it.";

describe("ComposerInput attachment whose text could not be read", () => {
    afterEach(() => {
        harness.extraction = undefined;
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        vi.clearAllMocks();
    });

    it("says why under the file, ties it to the file by its description, and still lets the message go", async () => {
        harness.extraction = { reason: "timeout", status: "failed" };
        useChatUIStore.getState().setComposerText("see notes");

        const { addAttachment, updateAttachment } = useChatUIStore.getState();
        const id = addAttachment(new File(["x"], "plan.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }));

        updateAttachment(id, { fileId: "file-1", status: "complete" });
        renderComposer();

        const chip = screen.getByRole("group", { name: "plan.docx" });

        expect(chip.getAttribute("aria-describedby")).toBe(screen.getByText("Reading this document took too long.").id);
        expect(screen.getByRole("button", { name: "Try again to read plan.docx" })).toBeTruthy();

        pressSend();

        await waitFor(() => {
            expect(harness.sendMessage).toHaveBeenCalledWith("see notes", [expect.objectContaining({ fileId: "file-1", id })], { draftFrom: undefined });
        });
    });
});

const PAGE_LINE = /page \d/;

/* eslint-disable testing-library/no-node-access -- focus placement (document.activeElement) and that a chip's one live region stays the same element are what the document-job tests assert */
describe("ComposerInput attachment being read by a document job", () => {
    const addDocument = (): string => {
        const { addAttachment, updateAttachment } = useChatUIStore.getState();
        const id = addAttachment(new File(["x"], "plan.pdf", { type: "application/pdf" }));

        updateAttachment(id, { fileId: "file-1", status: "complete" });

        return id;
    };

    let ticks = 0;

    /** Make the chip read the harness again: the extraction hooks are mocked, so a change to the draft's file is what draws it. */
    const poke = (id: string) => {
        act(() => {
            ticks += 1;
            useChatUIStore.getState().updateAttachment(id, { progress: ticks });
        });
    };

    const chipOf = (container: HTMLElement): HTMLElement => container.querySelector<HTMLElement>('[data-attachment-name="plan.pdf"]') as HTMLElement;

    afterEach(() => {
        harness.extraction = undefined;
        harness.isRetrying = false;
        harness.isStopping = false;
        harness.stopFailed = false;
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        vi.clearAllMocks();
    });

    it("shows how far the reading is and stops it from the chip", async () => {
        const user = userEvent.setup();

        harness.extraction = { cancellable: true, progress: { pagesDone: 3, pagesTotal: 12 }, status: "processing" };
        addDocument();
        renderComposer();

        expect(screen.getByText("Reading — page 3 of 12")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Stop reading plan.pdf" }));
        expect(harness.stopReading).toHaveBeenCalledOnce();
    });

    it("offers no Stop for a read that cannot be stopped, and keeps the plain wording without a length", () => {
        harness.extraction = { progress: { pagesDone: 0, pagesTotal: 0 }, status: "processing" };
        addDocument();
        renderComposer();

        expect(screen.queryByRole("button", { name: "Stop reading plan.pdf" })).toBeNull();
        expect(screen.queryByText(PAGE_LINE)).toBeNull();
    });

    it("tells a screen reader the reading by tenths of the document, not by page", () => {
        harness.extraction = { cancellable: true, progress: { pagesDone: 41, pagesTotal: 100 }, status: "processing" };
        addDocument();
        renderComposer();

        expect(screen.getByText('Reading "plan.pdf": 40% done').closest('[role="status"]')).not.toBeNull();
    });

    it("keeps one live region mounted from before the reading to after the stop, so the stopped text is an update to it", () => {
        const id = addDocument();
        const { container } = renderComposer();
        const region = chipOf(container).querySelector('[role="status"]');

        // Mounted while nothing is known yet, and empty.
        expect(region).not.toBeNull();
        expect(region?.textContent).toBe("");

        harness.extraction = { cancellable: true, status: "processing" };
        poke(id);
        expect(chipOf(container).querySelector('[role="status"]')).toBe(region);
        expect(region?.textContent).toBe('Reading "plan.pdf"…');

        harness.extraction = { reason: "cancelled", status: "failed" };
        poke(id);
        expect(chipOf(container).querySelector('[role="status"]')).toBe(region);
        expect(region?.textContent).toContain("Reading this document was stopped.");
    });

    it("moves focus to Try again when a stop pressed on the chip ends the reading as stopped", async () => {
        const user = userEvent.setup();

        harness.extraction = { cancellable: true, progress: { pagesDone: 3, pagesTotal: 12 }, status: "processing" };

        const id = addDocument();

        renderComposer();

        const stop = screen.getByRole("button", { name: "Stop reading plan.pdf" });

        await user.click(stop);
        expect(document.activeElement).toBe(stop);

        // The answer is in while the call still runs: Stop leaves with the reading, and focus has nowhere to stay.
        harness.isStopping = true;
        harness.extraction = { reason: "cancelled", status: "failed" };
        poke(id);
        expect(screen.queryByRole("button", { name: "Stop reading plan.pdf" })).toBeNull();
        expect(document.activeElement).toBe(document.body);

        // The call settles: focus goes where the person can go on.
        harness.isStopping = false;
        poke(id);
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Try again to read plan.pdf" }));
    });

    it("waits for the status when the stop is answered before the status has changed", async () => {
        const user = userEvent.setup();

        harness.extraction = { cancellable: true, progress: { pagesDone: 3, pagesTotal: 12 }, status: "processing" };

        const id = addDocument();

        renderComposer();

        const stop = screen.getByRole("button", { name: "Stop reading plan.pdf" });

        await user.click(stop);
        harness.isStopping = true;
        poke(id);

        // The call is answered, and one stale poll still says processing: Stop is still there, and so is focus.
        harness.isStopping = false;
        poke(id);
        expect(document.activeElement).toBe(stop);

        // The next poll says stopped: Stop leaves, and focus follows to Try again.
        harness.extraction = { reason: "cancelled", status: "failed" };
        poke(id);
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Try again to read plan.pdf" }));
    });

    it("falls back to Remove when the reading ends some other way than stopped", async () => {
        const user = userEvent.setup();

        harness.extraction = { cancellable: true, progress: { pagesDone: 11, pagesTotal: 12 }, status: "processing" };

        const id = addDocument();
        const { container } = renderComposer();

        await user.click(screen.getByRole("button", { name: "Stop reading plan.pdf" }));

        // The job finished just as Stop was pressed: nothing was stopped, and there is no Try again.
        harness.isStopping = true;
        harness.extraction = { status: "completed" };
        poke(id);
        harness.isStopping = false;
        poke(id);

        expect(screen.queryByRole("button", { name: "Try again to read plan.pdf" })).toBeNull();
        expect(document.activeElement).toBe(within(chipOf(container)).getByRole("button", { name: "Remove" }));
    });

    it("falls back to Remove when Try again is pressed and its notice leaves", async () => {
        const user = userEvent.setup();

        harness.extraction = { reason: "timeout", status: "failed" };

        const id = addDocument();
        const { container } = renderComposer();

        await user.click(screen.getByRole("button", { name: "Try again to read plan.pdf" }));
        expect(harness.retryReading).toHaveBeenCalledOnce();

        harness.isRetrying = true;
        poke(id);

        // The reading starts over: the notice and its button are gone.
        harness.extraction = { status: "pending" };
        harness.isRetrying = false;
        poke(id);

        expect(screen.queryByRole("button", { name: "Try again to read plan.pdf" })).toBeNull();
        expect(document.activeElement).toBe(within(chipOf(container)).getByRole("button", { name: "Remove" }));
    });

    it("lets go of a stop that failed, so a later stop from elsewhere does not take focus", async () => {
        const user = userEvent.setup();

        harness.extraction = { cancellable: true, progress: { pagesDone: 3, pagesTotal: 12 }, status: "processing" };

        const id = addDocument();

        renderComposer();

        const stop = screen.getByRole("button", { name: "Stop reading plan.pdf" });

        await user.click(stop);
        harness.isStopping = true;
        poke(id);
        harness.isStopping = false;
        harness.stopFailed = true;
        poke(id);
        expect(document.activeElement).toBe(stop);

        // The job is later stopped from another tab: this chip did not ask for it.
        harness.extraction = { reason: "cancelled", status: "failed" };
        poke(id);
        expect(screen.queryByRole("button", { name: "Stop reading plan.pdf" })).toBeNull();
        expect(document.activeElement).toBe(document.body);
    });

    it("leaves focus where the person moved it while the stop ran", async () => {
        const user = userEvent.setup();

        harness.extraction = { cancellable: true, progress: { pagesDone: 3, pagesTotal: 12 }, status: "processing" };

        const id = addDocument();
        const { container } = renderComposer();

        await user.click(screen.getByRole("button", { name: "Stop reading plan.pdf" }));

        const remove = within(chipOf(container)).getByRole("button", { name: "Remove" });

        remove.focus();
        harness.isStopping = true;
        harness.extraction = { reason: "cancelled", status: "failed" };
        poke(id);
        harness.isStopping = false;
        poke(id);

        expect(document.activeElement).toBe(remove);
    });

    it("does not take focus for a reading that was stopped somewhere else", () => {
        harness.extraction = { reason: "cancelled", status: "failed" };
        addDocument();
        renderComposer();

        expect(screen.getByRole("button", { name: "Try again to read plan.pdf" })).toBeTruthy();
        expect(document.activeElement).toBe(document.body);
    });
});
/* eslint-enable testing-library/no-node-access */

describe("ComposerInput send during an upload", () => {
    beforeEach(() => {
        harness.session = { data: { user: { id: "user-1" } }, isPending: false };
        useChatUIStore.getState().setComposerText("see notes");
    });

    afterEach(() => {
        harness.isStreaming = false;
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        vi.clearAllMocks();
    });

    it("waits for the upload instead of sending, and shows the send as pending", () => {
        addUpload("uploading");
        renderComposer();
        pressSend();

        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(sendState()).toBe("waiting");
        expect(useChatUIStore.getState().composerText).toBe("see notes");
    });

    it("sends once the upload completes, with the finished file", async () => {
        const id = addUpload("uploading");

        renderComposer();
        pressSend();

        useChatUIStore.getState().updateAttachment(id, { fileId: "file-1", progress: 100, status: "complete" });

        await waitFor(() => {
            expect(harness.sendMessage).toHaveBeenCalledWith("see notes", [expect.objectContaining({ fileId: "file-1", id, status: "complete" })], {
                draftFrom: undefined,
            });
        });
        expect(sendState()).toBe("ready");
    });

    it("ends the wait when the finished draft is sent by hand, so no unsent notice follows it", async () => {
        const id = addUpload("uploading");

        renderComposer();
        pressSend();

        act(() => {
            useChatUIStore.getState().updateAttachment(id, { fileId: "file-1", status: "complete" });
            pressSend();
        });

        await waitFor(() => {
            expect(harness.sendMessage).toHaveBeenCalledTimes(1);
        });
        expect(harness.showInfo).not.toHaveBeenCalled();
    });

    it("sends once with the finished file when a placeholder is swapped for the real file while the send waits", async () => {
        const id = addUpload("uploading");

        renderComposer();
        pressSend();

        // A vault file, a restored file or a chat reference starts as an empty placeholder and gets its real file mid-upload.
        useChatUIStore.getState().updateAttachment(id, { file: new File(["real"], "notes.txt") });
        useChatUIStore.getState().updateAttachment(id, { fileId: "file-1", status: "complete" });

        await waitFor(() => {
            expect(harness.sendMessage).toHaveBeenCalledTimes(1);
        });
        expect(harness.sendMessage).toHaveBeenCalledWith("see notes", [expect.objectContaining({ fileId: "file-1", id, status: "complete" })], {
            draftFrom: undefined,
        });
        expect(harness.showInfo).not.toHaveBeenCalled();
    });

    it("says why when the draft grows too large to send while the uploads run, and sends nothing", async () => {
        const id = addUpload("uploading");

        renderComposer();
        pressSend();

        useChatUIStore.getState().updateAttachment(id, { file: new File(["x".repeat(400_001)], "notes.txt", { type: "text/plain" }) });
        useChatUIStore.getState().updateAttachment(id, { fileId: "file-1", status: "complete" });

        await waitFor(() => {
            expect(harness.showError).toHaveBeenCalledWith(expect.stringContaining("too large"));
        });
        expect(harness.sendMessage).not.toHaveBeenCalled();
        // The send state settles after the error is shown, in a later render: read it when it has, not at once.
        await waitFor(() => {
            expect(sendState()).toBe("ready");
        });
    });

    it("sends nothing once Stop is pressed while the send waits for the uploads", async () => {
        harness.isStreaming = true;

        const id = addUpload("uploading");

        renderComposer();
        pressSend();
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));

        expect(sendState()).toBe("ready");

        harness.isStreaming = false;
        useChatUIStore.getState().updateAttachment(id, { fileId: "file-1", status: "complete" });

        await waitFor(() => {
            expect(useChatUIStore.getState().composerAttachments[0]?.status).toBe("complete");
        });
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("does not send a guest's waiting draft as the account the guest signs into", async () => {
        harness.session = { data: null, isPending: false };

        const id = addUpload("uploading");
        const view = renderComposer();

        pressSend();

        harness.session = { data: { user: { id: "user-2" } }, isPending: false };
        view.rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ComposerInput />
            </QueryClientProvider>,
        );
        useChatUIStore.getState().updateAttachment(id, { fileId: "file-1", status: "complete" });

        await waitFor(() => {
            expect(sendState()).toBe("ready");
        });
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("sends a converted text once as its file, without the text, when send is pressed while it uploads", async () => {
        let finish = (): void => {};

        harness.upload.mockImplementation(
            async ({ file }) =>
                await new Promise((resolve) => {
                    finish = () => resolve({ file, metadata: { fileId: "file-text" }, name: file.name });
                }),
        );

        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Convert" }));
        pressSend();

        act(() => {
            finish();
        });

        await waitFor(() => {
            expect(harness.sendMessage).toHaveBeenCalledTimes(1);
        });
        expect(harness.sendMessage).toHaveBeenCalledWith("", [expect.objectContaining({ fileId: "file-text", status: "complete" })], { draftFrom: undefined });
        expect(harness.showInfo).not.toHaveBeenCalled();
    });

    it("keeps the text in its composer when a conversion fails while a send waits, and sends nothing", async () => {
        harness.upload.mockRejectedValue(new Error("offline"));

        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Convert" }));
        pressSend();

        await waitFor(() => {
            expect(harness.showInfo).toHaveBeenCalledWith(editedMessage);
        });
        expect(useChatUIStore.getState().composerText).toBe("see notes");
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("does not send while the session still loads, and sends once the account is known", async () => {
        harness.session = { data: null, isPending: true };

        const id = addUpload("uploading");
        const view = renderComposer();

        pressSend();

        await act(async () => {
            useChatUIStore.getState().updateAttachment(id, { fileId: "file-1", status: "complete" });
        });

        expect(harness.sendMessage).not.toHaveBeenCalled();

        harness.session = { data: { user: { id: "user-1" } }, isPending: false };
        view.rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ComposerInput />
            </QueryClientProvider>,
        );

        await waitFor(() => {
            expect(harness.sendMessage).toHaveBeenCalledTimes(1);
        });
    });

    it.each([
        ["more text", "see notes and more"],
        ["the whole text deleted", ""],
    ])("keeps the draft and sends nothing when it is edited (%s) while a conversion uploads", async (_name, edited) => {
        let finish = (): void => {};

        harness.upload.mockImplementation(
            async ({ file }) =>
                await new Promise((resolve) => {
                    finish = () => resolve({ file, metadata: { fileId: "file-text" }, name: file.name });
                }),
        );

        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Convert" }));
        pressSend();

        act(() => {
            useChatUIStore.getState().setComposerText(edited);
        });
        act(() => {
            finish();
        });

        await waitFor(() => {
            expect(harness.showInfo).toHaveBeenCalledWith(editedMessage);
        });
        expect(useChatUIStore.getState().composerText).toBe(edited);
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("sends only once, however often send is pressed while waiting", async () => {
        const id = addUpload("uploading");

        renderComposer();
        pressSend();
        pressSend();

        useChatUIStore.getState().updateAttachment(id, { fileId: "file-1", status: "complete" });

        await waitFor(() => {
            expect(harness.sendMessage).toHaveBeenCalledTimes(1);
        });
    });

    it("does not send when an upload fails, and says so", async () => {
        const id = addUpload("uploading");

        renderComposer();
        pressSend();

        useChatUIStore.getState().updateAttachment(id, { error: "boom", status: "error" });

        await waitFor(() => {
            expect(harness.showError).toHaveBeenCalledWith('"notes.txt" could not be uploaded, so the message was not sent.');
        });
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(sendState()).toBe("ready");
    });

    it("sends the text once the failed file is removed and send is pressed again", () => {
        const id = addUpload("error");

        renderComposer();
        pressSend();

        expect(harness.showError).toHaveBeenCalledWith('"notes.txt" could not be uploaded, so the message was not sent.');
        expect(harness.sendMessage).not.toHaveBeenCalled();

        useChatUIStore.getState().removeAttachment(id);
        pressSend();

        expect(harness.sendMessage).toHaveBeenCalledWith("see notes", [], { draftFrom: undefined });
    });

    it("ends the wait, sends nothing and says so when a file still uploading is removed", async () => {
        const id = addUpload("uploading");

        renderComposer();
        pressSend();

        useChatUIStore.getState().removeAttachment(id);

        await waitFor(() => {
            expect(sendState()).toBe("ready");
        });
        expect(harness.showInfo).toHaveBeenCalledWith(editedMessage);
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("see notes");
    });

    it("sends nothing when the text is edited while the uploads run, and says so", async () => {
        const id = addUpload("uploading");

        renderComposer();
        pressSend();

        useChatUIStore.getState().setComposerText("see notes, and the other one");
        useChatUIStore.getState().updateAttachment(id, { fileId: "file-1", status: "complete" });

        await waitFor(() => {
            expect(harness.showInfo).toHaveBeenCalledWith(editedMessage);
        });
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(sendState()).toBe("ready");
        expect(useChatUIStore.getState().composerText).toBe("see notes, and the other one");
    });

    it("says so and keeps the draft when the uploads finish while a reply streams and there is no queue", async () => {
        harness.isStreaming = true;

        const id = addUpload("uploading");

        renderComposer();
        pressSend();

        useChatUIStore.getState().updateAttachment(id, { fileId: "file-1", status: "complete" });

        await waitFor(() => {
            expect(harness.showInfo).toHaveBeenCalledWith("The uploads finished, but the message was not sent. Press send to send it.");
        });
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("see notes");
    });

    it("says so and keeps the draft when the uploads finish while the composer is locked", async () => {
        const id = addUpload("uploading");
        const view = renderComposer();

        pressSend();

        view.rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ComposerInput disabled />
            </QueryClientProvider>,
        );
        useChatUIStore.getState().updateAttachment(id, { fileId: "file-1", status: "complete" });

        await waitFor(() => {
            expect(harness.showInfo).toHaveBeenCalledWith("The uploads finished, but the message was not sent. Press send to send it.");
        });
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(sendState()).toBe("ready");
        expect(useChatUIStore.getState().composerText).toBe("see notes");
    });
});

describe("drawing on an attached image", () => {
    afterEach(() => {
        useChatUIStore.getState().clearComposer();
    });

    it("opens the drawing dialog from the image's thumbnail", async () => {
        URL.createObjectURL = () => "blob:photo";
        URL.revokeObjectURL = () => undefined;

        const { addAttachment, updateAttachment } = useChatUIStore.getState();

        updateAttachment(addAttachment(new File(["png"], "photo.png", { type: "image/png" })), { fileId: "file-1", status: "complete" });
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Draw on photo.png" }));

        await expect(screen.findByRole("dialog", { name: "Draw on image" }, { timeout: 8000 })).resolves.toBeDefined();
    });
});

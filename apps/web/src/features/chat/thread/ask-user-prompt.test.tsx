// @vitest-environment jsdom

import type { ToolPart } from "@neore/chat-ui/types";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { clearSendStarting, markSendStarting } from "@/features/chat/core/utils/send-in-flight";
import {
    dropStoredDrafts,
    peekComposerDraft,
    saveComposerDraft,
    setDraftBound,
    setSplitViewMounted,
    takeComposerDraftState,
} from "@/features/chat/split/composer-drafts";
import { clearSentDraft, paneFocusEpoch } from "@/features/chat/split/pane-state";
import { useSplitLayoutStore } from "@/features/chat/split/split-layout-store";
import { resetStoredDraftsForTests } from "@/features/chat/split/stored-drafts";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import AskUserPrompt, { AskUserCard } from "./ask-user-prompt";
import type { AttachedFile } from "./use-ask-user-attachments";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const harness = vi.hoisted(() => {
    return {
        composerThreadId: undefined as string | undefined,
        files: [] as AttachedFile[],
        mutateAsync: vi.fn<(args: unknown) => Promise<unknown>>(),
        showError: vi.fn(),
        showInfo: vi.fn(),
    };
});

vi.mock(import("@tanstack/react-query"), async (importOriginal) => {
    const useMutation = () => {
        return { isPending: false, mutateAsync: harness.mutateAsync };
    };

    return { ...(await importOriginal()), useMutation: useMutation as never };
});

vi.mock(import("@/lib/lunora/crpc"), async (importOriginal) => {
    const useCRPC = () => {
        return { chat: { ask_user: { answerAskUser: { mutationOptions: Object } } } };
    };

    return { ...(await importOriginal()), useCRPC: useCRPC as never };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { composerThreadId: harness.composerThreadId, thread: { userId: "user-a" }, threadId: "thread-1" };
        },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-a" } } };
        },
    };
});

vi.mock(import("./use-ask-user-attachments"), () => {
    return {
        useAskUserAttachments: () => {
            return {
                attachButtonRef: { current: null },
                attachFiles: vi.fn(),
                attachNotice: null,
                cancelSelection: vi.fn(),
                fileInputRef: { current: null },
                files: harness.files,
                removeFile: vi.fn(),
                uploading: false,
            };
        },
    };
});

vi.mock(import("@/lib/toast"), async (importOriginal) => {
    return { ...(await importOriginal()), showError: harness.showError, showInfo: harness.showInfo };
});

const partOf = (input: unknown): ToolPart => ({ approval: { id: "approval-1" }, input, state: "approval-requested", type: "tool-askUser" }) as ToolPart;

const single = partOf({ choices: ["Red", "Blue"], question: "Which colour?" });

/** Lets what the request's answer sets off run. */
const settle = async () => {
    await act(async () => {
        await vi.dynamicImportSettled();
        await new Promise((resolve) => {
            setTimeout(resolve, 0);
        });
    });
};

/** Presses Dismiss and lets the dismissal's promise run. */
const dismiss = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await settle();
};

/** Leaves the request unanswered until the returned call, so what changes meanwhile does not depend on timing. */
const holdRequest = () => {
    const server = new EventTarget();

    harness.mutateAsync.mockImplementation(
        async () =>
            await new Promise((resolve) => {
                server.addEventListener("answer", resolve, { once: true });
            }),
    );

    return async () => {
        server.dispatchEvent(new Event("answer"));
        await settle();
    };
};

const type = (label: string, value: string) => {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

const setSplitView = (enabled: boolean) => {
    useUIStateStore.setState((state) => {
        return { preferences: { ...state.preferences, splitViewEnabled: enabled } };
    });
    setSplitViewMounted(enabled);
};

/** Split view with `thread-1` in a pane that does not have focus. */
const unfocusPane = () => {
    setSplitView(true);
    useSplitLayoutStore.setState({
        layout: {
            focus: 0,
            panes: [
                { active: 0, tabs: ["thread-2"] },
                { active: 0, tabs: ["thread-1"] },
            ],
            sizes: {},
        },
    });
};

/** What a send of `thread-1` does once its pinned goal is read: it clears the sent draft, and then it has started. */
const finishSend = async (sentText: string, focusAtStart: number) => {
    await act(async () => {
        clearSentDraft("thread-1", sentText, focusAtStart);
        clearSendStarting("thread-1");
    });
};

describe("AskUserPrompt dismissal", () => {
    beforeEach(() => {
        localStorage.clear();
        resetStoredDraftsForTests();
        useChatUIStore.getState().reset();
        useModelStore.setState({ selectedModelThreadId: "thread-1" });
        setSplitView(false);
        setDraftBound("thread-1", true);
        takeComposerDraftState("thread-1");
        takeComposerDraftState("parent-1");
        harness.composerThreadId = undefined;
        harness.files = [];
        harness.mutateAsync.mockReset().mockResolvedValue({ alreadyResolved: false, streamId: null });
        harness.showError.mockClear();
        harness.showInfo.mockClear();
    });

    it("moves the typed answer into an empty composer and still dismisses with a null answer", async () => {
        render(<AskUserPrompt part={single} />);
        type("Your answer", "  Green, please  ");
        await dismiss();

        expect(harness.mutateAsync).toHaveBeenCalledWith({ answer: null, approvalId: "approval-1", threadId: "thread-1" });
        expect(useChatUIStore.getState().composerText).toBe("Green, please");
        expect(useChatUIStore.getState().composerDraftFrom).toBeUndefined();
        expect(harness.showInfo).toHaveBeenCalledWith("Your answer was moved to the message box.");
    });

    it("appends after a blank line, keeping the draft already in the composer", async () => {
        useChatUIStore.getState().setComposerText("My own draft");
        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        expect(useChatUIStore.getState().composerText).toBe("My own draft\n\nGreen");
    });

    it("moves nothing when nothing was typed or attached", async () => {
        useChatUIStore.getState().setComposerText("My own draft");
        render(<AskUserPrompt part={single} />);
        type("Your answer", " ".repeat(3));
        await dismiss();

        expect(useChatUIStore.getState().composerText).toBe("My own draft");
        expect(harness.showInfo).not.toHaveBeenCalled();
    });

    it("labels each typed answer of several questions with its question and leaves out the picked choices", async () => {
        render(
            <AskUserPrompt
                part={partOf({
                    questions: [
                        { choices: ["Web", "Phone"], question: "Which platform?" },
                        { question: "Who is it for?" },
                        { question: "Anything else?" },
                        { question: `How should ${"very ".repeat(20)}long questions read?` },
                    ],
                })}
            />,
        );
        fireEvent.click(screen.getByLabelText("Web"));
        type("Note for: Who is it for?", "My team");
        type(`Note for: How should ${"very ".repeat(20)}long questions read?`, "Short");
        await dismiss();

        expect(useChatUIStore.getState().composerText).toBe(`Who is it for: My team\nHow should ${"very ".repeat(9)}ver…: Short`);
        // The labels are the agent's words, so the draft is not read as typed.
        expect(useChatUIStore.getState().composerDraftFrom).toBe("assistantText");
    });

    it("moves the uploaded files into the composer's attachments", async () => {
        harness.files = [
            { fileId: "file-1", mediaType: "image/png", name: "photo.png", size: 12 },
            { fileId: "file-2", mediaType: "application/pdf", name: "plan.pdf", size: 34 },
        ];
        render(<AskUserPrompt part={single} />);
        await dismiss();

        expect(useChatUIStore.getState().composerAttachments).toMatchObject([
            { fileId: "file-1", name: "photo.png", restoredSize: 12, status: "complete", type: "image" },
            { fileId: "file-2", name: "plan.pdf", restoredSize: 34, status: "complete", type: "document" },
        ]);
        expect(useChatUIStore.getState().composerText).toBe("");
    });

    it("leaves everything in the card when the dismissal fails", async () => {
        harness.mutateAsync.mockRejectedValue(new Error("offline"));
        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        expect(useChatUIStore.getState().composerText).toBe("");
        expect(screen.getByLabelText<HTMLTextAreaElement>("Your answer").value).toBe("Green");
        expect(harness.showError).toHaveBeenCalledOnce();
    });

    it("still moves the text when the card is gone before the dismissal answers", async () => {
        const answer = holdRequest();

        const { unmount } = render(<AskUserPrompt part={single} />);

        type("Your answer", "Green");
        await dismiss();
        expect(useChatUIStore.getState().composerText).toBe("");

        unmount();
        await answer();

        expect(useChatUIStore.getState().composerText).toBe("Green");
    });

    it("parks the text with its own chat when another chat owns the composer", async () => {
        useModelStore.setState({ selectedModelThreadId: "thread-2" });
        useChatUIStore.getState().setComposerText("The other chat's draft");
        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        expect(useChatUIStore.getState().composerText).toBe("The other chat's draft");
        expect(peekComposerDraft("thread-1")?.composerText).toBe("Green");
    });

    it("moves a comparison column's text to the composer of the comparison", async () => {
        harness.composerThreadId = "parent-1";
        useModelStore.setState({ selectedModelThreadId: "parent-1" });
        setDraftBound("parent-1", true);
        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        expect(useChatUIStore.getState().composerText).toBe("Green");
    });

    it("parks the text when a new chat was opened before the dismissal answered", async () => {
        const answer = holdRequest();

        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        // `/chat`: the model store describes no chat, and the composer is the new chat's.
        useModelStore.setState({ selectedModelThreadId: undefined });
        setDraftBound("thread-1", false);
        setDraftBound("new", true);
        await answer();

        expect(useChatUIStore.getState().composerText).toBe("");
        expect(peekComposerDraft("thread-1")?.composerText).toBe("Green");
    });

    it("moves nothing once the account's drafts were dropped before the dismissal answered", async () => {
        harness.files = [{ fileId: "file-1", mediaType: "image/png", name: "photo.png", size: 12 }];
        const answer = holdRequest();

        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        dropStoredDrafts("user-a");
        await answer();

        expect(useChatUIStore.getState().composerText).toBe("");
        expect(useChatUIStore.getState().composerAttachments).toHaveLength(0);
        expect(peekComposerDraft("thread-1")).toBeUndefined();
        expect(harness.showInfo).not.toHaveBeenCalled();
    });

    it("adds to the parked draft of an unfocused split pane, holding each file once", async () => {
        unfocusPane();
        saveComposerDraft("thread-1", {
            composerAttachments: [{ file: new File([], "photo.png"), fileId: "file-1", id: "held", name: "photo.png", status: "complete", type: "image" }],
            composerText: "Parked draft",
        });
        harness.files = [
            { fileId: "file-1", mediaType: "image/png", name: "photo.png", size: 12 },
            { fileId: "file-2", mediaType: "application/octet-stream", name: "data.bin", size: 34 },
        ];
        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        expect(peekComposerDraft("thread-1")?.composerText).toBe("Parked draft\n\nGreen");
        expect(peekComposerDraft("thread-1")?.composerAttachments).toMatchObject([
            { fileId: "file-1", id: "held" },
            { fileId: "file-2", status: "complete", type: "file" },
        ]);
        expect(useChatUIStore.getState().composerText).toBe("");
        expect(useChatUIStore.getState().composerAttachments).toHaveLength(0);
    });

    it("moves nothing, and says nothing, for an answer of only hidden characters", async () => {
        render(<AskUserPrompt part={single} />);
        type("Your answer", "\u{200B}\u{200B} \u{200B}");
        await dismiss();

        expect(useChatUIStore.getState().composerText).toBe("");
        expect(harness.showInfo).not.toHaveBeenCalled();
    });

    it("leaves out a question whose note is only hidden characters, label and all", async () => {
        render(<AskUserPrompt part={partOf({ questions: [{ question: "Who is it for?" }] })} />);
        type("Note for: Who is it for?", "\u{200B}");
        await dismiss();

        expect(useChatUIStore.getState().composerText).toBe("");
        expect(harness.showInfo).not.toHaveBeenCalled();
    });

    it("waits for a starting send to clear its draft before moving the text and files in", async () => {
        harness.files = [{ fileId: "file-1", mediaType: "image/png", name: "photo.png", size: 12 }];
        useChatUIStore.getState().setComposerText("Being sent");
        markSendStarting("thread-1");
        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        expect(useChatUIStore.getState().composerText).toBe("Being sent");
        expect(harness.showInfo).not.toHaveBeenCalled();

        await finishSend("Being sent", paneFocusEpoch());

        expect(useChatUIStore.getState().composerText).toBe("Green");
        expect(useChatUIStore.getState().composerAttachments).toMatchObject([{ fileId: "file-1" }]);
        expect(harness.showInfo).toHaveBeenCalledOnce();
    });

    it("waits the same way for a chat that is no longer live, whose parked draft the send takes", async () => {
        unfocusPane();
        saveComposerDraft("thread-1", { composerText: "Being sent" });
        markSendStarting("thread-1");
        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        expect(peekComposerDraft("thread-1")?.composerText).toBe("Being sent");

        // Focus moved since the send started, so the live composer is not this send's to clear.
        await finishSend("Being sent", paneFocusEpoch() - 1);

        expect(peekComposerDraft("thread-1")?.composerText).toBe("Green");
    });

    it("moves nothing when the account's drafts were dropped while it waited for a send", async () => {
        markSendStarting("thread-1");
        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        dropStoredDrafts("user-a");
        await finishSend("", paneFocusEpoch());

        expect(useChatUIStore.getState().composerText).toBe("");
        expect(harness.showInfo).not.toHaveBeenCalled();
    });

    it("moves a sub-agent's question, dismissed in the parent conversation, to that conversation's composer", async () => {
        render(<AskUserCard asker="/tidy" canAttach={false} composerThreadId="thread-1" isLocked={false} isOwner part={single} threadId="thread-child" />);
        type("Your answer", "Green");
        await dismiss();

        expect(harness.mutateAsync).toHaveBeenCalledWith({ answer: null, approvalId: "approval-1", threadId: "thread-child" });
        expect(useChatUIStore.getState().composerText).toBe("Green");
        expect(peekComposerDraft("thread-child")).toBeUndefined();
    });

    it("moves nothing when the question had already been resolved", async () => {
        harness.files = [{ fileId: "file-1", mediaType: "image/png", name: "photo.png", size: 12 }];
        harness.mutateAsync.mockResolvedValue({ alreadyResolved: true, streamId: null });
        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        expect(useChatUIStore.getState().composerText).toBe("");
        expect(useChatUIStore.getState().composerAttachments).toHaveLength(0);
        expect(harness.showInfo).not.toHaveBeenCalled();
    });
});

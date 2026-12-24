// @vitest-environment jsdom

import type { ToolPart } from "@neore/chat-ui/types";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { peekComposerDraft, takeComposerDraftState } from "@/features/chat/split/composer-drafts";

import AskUserPrompt from "./ask-user-prompt";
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

const after = async (milliseconds: number) => {
    await new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
    });
};

/** Presses Dismiss and lets the dismissal's promise run. */
const dismiss = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await act(async () => await after(0));
};

const type = (label: string, value: string) => {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

describe("AskUserPrompt dismissal", () => {
    beforeEach(() => {
        useChatUIStore.getState().reset();
        useModelStore.setState({ selectedModelThreadId: undefined });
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
        harness.mutateAsync.mockImplementation(async () => await after(20));

        const { unmount } = render(<AskUserPrompt part={single} />);

        type("Your answer", "Green");
        await dismiss();
        expect(useChatUIStore.getState().composerText).toBe("");

        unmount();
        await after(30);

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
        render(<AskUserPrompt part={single} />);
        type("Your answer", "Green");
        await dismiss();

        expect(useChatUIStore.getState().composerText).toBe("Green");
    });
});

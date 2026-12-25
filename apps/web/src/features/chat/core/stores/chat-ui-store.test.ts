import { stripHiddenText } from "@neore/ai/utils";
import { latestPdfUrl, rememberPdfUrl } from "@neore/ui/utils/pdf-preview-event";
import { beforeEach, describe, expect, it } from "vitest";

import type { ReferenceSelection } from "@/features/chat/components/reference-picker/types";

import type { PendingAttachment } from "./chat-ui-store";
import { closeSidePanelForSessionSwitch, isDocumentOpen, useChatUIStore } from "./chat-ui-store";

const attachment = { fileId: "file-1", id: "a1", status: "complete" } as PendingAttachment;
const reference = { id: "r1", url: "https://example.com/r1.png" } as ReferenceSelection;
const draft = { attachedReferences: [reference], composerAttachments: [attachment], composerText: "hello" };

describe("restoreComposer", () => {
    beforeEach(() => {
        useChatUIStore.getState().reset();
    });

    it("puts text, attachments and references back into an empty composer", () => {
        useChatUIStore.getState().restoreComposer(draft);

        const { attachedReferences, composerAttachments, composerText } = useChatUIStore.getState();

        expect({ attachedReferences, composerAttachments, composerText }).toStrictEqual(draft);
    });

    it("filters hidden characters out of the restored draft and counts them once", () => {
        useChatUIStore.getState().restoreComposer({ ...draft, composerText: "hi\u{E0041}\u{E0042}\u{202E}" });

        expect(useChatUIStore.getState().composerText).toBe("hi");
        expect(useChatUIStore.getState().composerHiddenRemoved).toBe(3);
    });

    it.each([
        ["text", { composerText: "new draft" }],
        ["attachments", { composerAttachments: [{ ...attachment, id: "a2" }] }],
        ["references", { attachedReferences: [{ ...reference, id: "r2" }] }],
    ])("leaves a draft with only %s alone", (_, started) => {
        useChatUIStore.setState(started);
        const before = useChatUIStore.getState();

        useChatUIStore.getState().restoreComposer(draft);

        const after = useChatUIStore.getState();

        expect(after.composerText).toBe(before.composerText);
        expect(after.composerAttachments).toBe(before.composerAttachments);
        expect(after.attachedReferences).toBe(before.attachedReferences);
    });
});

describe("addAttachment", () => {
    it("takes any recording for a voice note, also one that was dropped in, so its card says what a model gets", () => {
        useChatUIStore.getState().reset();
        useChatUIStore.getState().addAttachment(new File(["sound"], "memo.wav", { type: "audio/wav" }));
        useChatUIStore.getState().addAttachment(new File(["text"], "notes.txt", { type: "text/plain" }));

        const [memo, notes] = useChatUIStore.getState().composerAttachments;

        expect(memo?.voiceNote).toStrictEqual({ transcript: "" });
        expect(notes).not.toHaveProperty("voiceNote");
    });
});

describe("setComposerText hidden characters", () => {
    beforeEach(() => {
        useChatUIStore.getState().reset();
    });

    it("keeps tag characters out of the draft and counts what it removed", () => {
        useChatUIStore.getState().setComposerText("hi\u{E0041}\u{E0042} there\u{202E}");

        expect(useChatUIStore.getState().composerText).toBe("hi there");
        expect(useChatUIStore.getState().composerHiddenRemoved).toBe(3);
    });

    it("strips a Persian ZWNJ as it is typed, and sending strips a lone trailing joiner", () => {
        const word = "\u{645}\u{6CC}\u{200C}\u{62E}\u{648}\u{627}\u{647}\u{645}";
        let typed = "";

        for (const character of word) {
            typed += character;
            useChatUIStore.getState().setComposerText(typed);
            typed = useChatUIStore.getState().composerText;
        }

        expect(typed).toBe("\u{645}\u{6CC}\u{62E}\u{648}\u{627}\u{647}\u{645}");
        expect(stripHiddenText("\u{645}\u{6CC}\u{200C}").text).toBe("\u{645}\u{6CC}");
    });

    it("forgets the count once the draft is empty", () => {
        useChatUIStore.getState().setComposerText("a\u{E0041}");
        useChatUIStore.getState().setComposerText("");

        expect(useChatUIStore.getState().composerHiddenRemoved).toBe(0);
    });

    it("still reports what was removed when the draft is left empty by it", () => {
        useChatUIStore.getState().setComposerText("\u{E0041}\u{E0042}");

        expect(useChatUIStore.getState().composerText).toBe("");
        expect(useChatUIStore.getState().composerHiddenRemoved).toBe(2);
    });

    it("adds characters removed from a paste that became a file", () => {
        useChatUIStore.getState().setComposerText("a\u{E0041}");
        useChatUIStore.getState().noteComposerHiddenRemoved(4);

        expect(useChatUIStore.getState().composerHiddenRemoved).toBe(5);
    });

    it("does not count the same characters again when the cleaned text comes back", () => {
        useChatUIStore.getState().setComposerText("a\u{E0041}b");
        useChatUIStore.getState().setComposerText("ab");
        useChatUIStore.getState().setComposerText("abc");

        expect(useChatUIStore.getState().composerHiddenRemoved).toBe(1);
    });
});

describe("the side-panel PDF preview", () => {
    const pdf = { filename: "report.pdf", threadId: "thread-1", url: "https://files.example.com/report.pdf" };

    beforeEach(() => {
        useChatUIStore.getState().reset();
    });

    it("is replaced by a document when one opens", () => {
        useChatUIStore.getState().openPreviewFile(pdf);
        useChatUIStore.getState().openCanvas("doc-1");

        expect(useChatUIStore.getState()).toMatchObject({ activeDocumentId: "doc-1", previewFile: null });
    });

    it("refuses a second chat's document while another chat's document is open, and keeps the first", () => {
        useChatUIStore.getState().openCanvas("doc-1", "thread-a");

        expect(useChatUIStore.getState().openCanvas("doc-2", "thread-b")).toBe(false);
        expect(useChatUIStore.getState()).toMatchObject({ activeDocumentId: "doc-1", canvasThreadId: "thread-a" });
    });

    it("opens a document in the same chat, or once the other chat's document is closed", () => {
        useChatUIStore.getState().openCanvas("doc-1", "thread-a");

        expect(useChatUIStore.getState().openCanvas("doc-2", "thread-a")).toBe(true);

        useChatUIStore.getState().closeCanvas();

        expect(useChatUIStore.getState().openCanvas("doc-3", "thread-b")).toBe(true);
        expect(useChatUIStore.getState().activeDocumentId).toBe("doc-3");
    });

    it.each([
        ["closes a PDF as an account switch starts", "pdf", "before", false],
        ["keeps a document with its edits until the switch has gone through", "document", "before", true],
        ["closes a document once the switch has gone through", "document", "after", false],
    ] as const)("%s", (_label, open, phase, staysOpen) => {
        if (open === "pdf") {
            useChatUIStore.getState().openPreviewFile(pdf);
        } else {
            useChatUIStore.getState().openCanvas("doc-1");
        }

        closeSidePanelForSessionSwitch(phase);

        expect(useChatUIStore.getState().isCanvasOpen).toBe(staysOpen);
    });

    it("forgets the old account's newest PDF links once the switch has gone through, and not before", () => {
        const opened = "https://files.example/report.pdf?sig=old";
        const renewed = "https://files.example/report.pdf?sig=new";

        rememberPdfUrl(renewed);
        closeSidePanelForSessionSwitch("before");

        expect(latestPdfUrl(opened)).toBe(renewed);

        closeSidePanelForSessionSwitch("after");

        expect(latestPdfUrl(opened)).toBe(opened);
    });

    it("counts an open document as blocking a PDF, and a PDF preview or a closed panel as not", () => {
        expect(isDocumentOpen(useChatUIStore.getState())).toBe(false);

        useChatUIStore.getState().openPreviewFile(pdf);

        expect(isDocumentOpen(useChatUIStore.getState())).toBe(false);

        useChatUIStore.getState().openCanvas("doc-1");

        expect(isDocumentOpen(useChatUIStore.getState())).toBe(true);

        useChatUIStore.getState().closeCanvas();

        expect(isDocumentOpen(useChatUIStore.getState())).toBe(false);
    });
});

// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";

import VoiceNoteCard from "./voice-note-card";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/ui/components/file-renderers/audio-waveform-player", () => {
    return { default: ({ peaks }: { peaks?: number[] }) => <div data-testid="player">{peaks?.length}</div> };
});

const NO_TRANSCRIPT = /this note has no transcript/u;
const WORDS_MISSING = /words may be missing/u;

const show = (change: object = {}) => {
    const store = useChatUIStore.getState();
    const id = store.addAttachment(new File([new Uint8Array(44 + 64_000)], "voice-note.wav", { type: "audio/wav" }));

    store.updateAttachment(id, { status: "complete", voiceNote: { transcript: "Move the review" }, ...change });

    const attachment = useChatUIStore.getState().composerAttachments[0];

    if (!attachment?.voiceNote) {
        throw new Error("The note is not in the draft");
    }

    render(
        <VoiceNoteCard
            attachment={{ ...attachment, voiceNote: attachment.voiceNote }}
            onRemove={vi.fn()}
            onRetry={vi.fn()}
            target={{ modelName: "Claude", reach: "transcript" }}
        />,
    );
};

const { createObjectURL, revokeObjectURL } = URL;

beforeEach(() => {
    useChatUIStore.getState().reset();
    URL.createObjectURL = () => "blob:note";
    URL.revokeObjectURL = () => {};
});

afterEach(() => {
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
});

describe("the voice note card", () => {
    it("plays the recording from its own peaks, so nothing has to be fetched", async () => {
        show();

        const player = await screen.findByTestId("player");

        expect(player.textContent).toBe("200");
        expect(screen.getByText("0:02")).toBeTruthy();
    });

    it("says before the send that the model gets the transcript instead", () => {
        show();

        expect(screen.getByText("Claude cannot hear recordings. It gets the transcript instead, so check it before you send.")).toBeTruthy();
    });

    it("asks for the words when there are none and the model cannot hear", () => {
        show({ voiceNote: { transcript: "" } });

        expect(screen.getByText(NO_TRANSCRIPT)).toBeTruthy();
    });

    it("keeps a correction in the draft, as an edit that ends a waiting send, and drops the warning about missing words", () => {
        show({ voiceNote: { isCut: true, transcript: "Move the" } });

        expect(screen.getByText(WORDS_MISSING)).toBeTruthy();

        fireEvent.change(screen.getByRole("textbox", { name: "Transcript" }), { target: { value: "Move the review to Thursday" } });

        expect(useChatUIStore.getState().composerAttachments[0]).toMatchObject({ revision: 1, voiceNote: { transcript: "Move the review to Thursday" } });
        expect(useChatUIStore.getState().composerAttachments[0]?.voiceNote).not.toHaveProperty("isCut");
    });

    it("offers no player for a note that came back after a reload, and still its words and length", () => {
        show({ file: new File([], "voice-note.wav", { type: "audio/wav" }), restoredSize: 44 + 64_000 });

        expect(screen.queryByTestId("player")).toBeNull();
        expect(screen.getByText("0:02")).toBeTruthy();
        expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Transcript" }).value).toBe("Move the review");
    });
});

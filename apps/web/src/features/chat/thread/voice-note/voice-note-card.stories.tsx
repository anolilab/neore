import { VOICE_NOTE_SAMPLE_RATE, voiceNoteWav } from "@neore/client-runtime";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";

import { floatTo16BitPcm } from "../dictation/pcm";
import VoiceNoteCard from "./voice-note-card";

const SECONDS = 6;

/** A tone that swells and fades, so the waveform has a shape. */
const tone = Float32Array.from(
    { length: SECONDS * VOICE_NOTE_SAMPLE_RATE },
    (_, index) => Math.sin((index / VOICE_NOTE_SAMPLE_RATE) * 2 * Math.PI * 220) * Math.abs(Math.sin((index / VOICE_NOTE_SAMPLE_RATE) * 2)) * 0.6,
);
const file = new File([voiceNoteWav([floatTo16BitPcm(tone)])], "voice-note.wav", { type: "audio/wav" });

const attachment = {
    file,
    fileId: "0193c1b2-7d1e-7a3c-9f00-0000000000f1",
    id: "attachment_note",
    name: file.name,
    status: "complete" as const,
    type: "file" as const,
    voiceNote: { transcript: "Can you move the launch review to Thursday and ask Grace whether the docs are ready?" },
};

const meta = {
    args: { attachment, onRemove: fn(), onRetry: fn(), target: { modelName: "Gemini 3 Flash", reach: "heard" } },
    component: VoiceNoteCard,
    decorators: [
        (Story) => (
            <div className="surface-flat w-[min(42rem,calc(100vw-2rem))] rounded-[20px] p-3">
                <Story />
            </div>
        ),
    ],
    title: "Chat/Voice note/Card",
} satisfies Meta<typeof VoiceNoteCard>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Heard: Story = {
    play: async ({ canvas }) => {
        const play = await canvas.findByRole("button", { name: "Play" }, { timeout: 8000 });

        // It is enabled once the recording has loaded into the player.
        await waitFor(() => expect(play).toBeEnabled(), { timeout: 8000 });
        await expect(canvas.getByText("Gemini 3 Flash hears the recording and reads the transcript.")).toBeVisible();
    },
};

export const ModelCannotHear: Story = { args: { target: { modelName: "Claude Sonnet 4.5", reach: "transcript" } } };

export const NoTranscript: Story = {
    args: { attachment: { ...attachment, voiceNote: { transcript: "" } }, target: { modelName: "Claude Sonnet 4.5", reach: "transcript" } },
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("textbox", { name: "Transcript" })).toHaveAccessibleDescription(/this note has no transcript/);
    },
};

export const TranscriptCut: Story = { args: { attachment: { ...attachment, voiceNote: { isCut: true, transcript: "Can you move the launch" } } } };

export const SensitiveTerms: Story = { args: { target: { modelName: "Gemini 3 Flash", reach: "terms" } } };

export const SeveralModels: Story = { args: { target: { reach: "varies" } } };

export const Uploading: Story = { args: { attachment: { ...attachment, progress: 42, status: "uploading" } } };

export const UploadFailed: Story = {
    args: { attachment: { ...attachment, status: "error" } },
    play: async ({ args, canvas, userEvent }) => {
        await userEvent.click(canvas.getByRole("button", { name: "Retry upload" }));
        await expect(args.onRetry).toHaveBeenCalledOnce();
    },
};

/** After a reload the note is its uploaded file: the words are kept, the sound is on the server. */
export const Restored: Story = {
    args: { attachment: { ...attachment, file: new File([], "voice-note.wav", { type: "audio/wav" }), restoredSize: file.size } },
};

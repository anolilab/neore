import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";

import VoiceNoteBar from "./voice-note-bar";
import type { VoiceNoteSession, VoiceNoteState } from "./voice-note-session";

/** A recording standing still in one state. */
const sessionIn = (state: Partial<VoiceNoteState> & Pick<VoiceNoteState, "phase">): VoiceNoteSession => {
    const shown: VoiceNoteState = { levels: [], seconds: 0, ...state };

    return { cancel: fn(), finish: fn(), getState: () => shown, subscribe: () => () => {} };
};

const speech = Array.from({ length: 50 }, (_, index) => 0.35 + 0.3 * Math.sin(index / 2) * Math.cos(index / 7));

const meta = {
    args: { onCancel: fn(), onRetry: fn(), session: sessionIn({ levels: speech, phase: "recording", seconds: 24 }) },
    component: VoiceNoteBar,
    decorators: [
        (Story) => (
            <div className="surface-flat w-[min(42rem,calc(100vw-2rem))] rounded-[20px] px-3 pt-1.5">
                <Story />
            </div>
        ),
    ],
    title: "Chat/Voice note/Recording bar",
} satisfies Meta<typeof VoiceNoteBar>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Recording: Story = {
    play: async ({ args, canvas, userEvent }) => {
        // Done has focus, so Enter ends the recording.
        await expect(canvas.getByRole("button", { name: "Done" })).toHaveFocus();
        await userEvent.keyboard("{Enter}");
        await expect(args.session.finish).toHaveBeenCalledOnce();
        await expect(canvas.getByText("0:24 / 2:00")).toBeVisible();
    },
};

export const Silent: Story = { args: { session: sessionIn({ levels: speech.map(() => 0), phase: "recording", seconds: 5 }) } };

export const LastSeconds: Story = {
    args: { session: sessionIn({ levels: speech, phase: "recording", seconds: 113 }) },
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("status")).toHaveTextContent("10 seconds left");
    },
};

export const Starting: Story = { args: { session: sessionIn({ phase: "starting" }) } };

export const Finishing: Story = { args: { session: sessionIn({ phase: "finishing", seconds: 24 }) } };

export const MicrophoneBlocked: Story = {
    args: { session: sessionIn({ failure: "denied", phase: "failed" }) },
    play: async ({ args, canvas, userEvent }) => {
        await expect(canvas.getByRole("alert")).toHaveTextContent("Microphone access is blocked.");
        await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
        await expect(args.onRetry).toHaveBeenCalledOnce();
    },
};

export const NoMicrophone: Story = { args: { session: sessionIn({ failure: "missing", phase: "failed" }) } };

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import VoiceModeButton from "./voice-mode-button";
import { sendVoiceModeEvent, useVoiceModeStore } from "./voice-mode-store";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("./voice-mode-controller", () => {
    return { default: () => null };
});
vi.mock("@/features/chat/thread/dictation/web-speech", () => {
    return { canCaptureRealtime: () => true, getSpeechRecognition: () => undefined };
});

const REASON = "Off while agents have the message.";
const phase = (): string => useVoiceModeStore.getState().state.phase;

beforeEach(() => {
    sendVoiceModeEvent({ type: "STOP" });
});

afterEach(() => {
    sendVoiceModeEvent({ type: "STOP" });
});

describe(VoiceModeButton, () => {
    it("can be reached and says why it cannot be used, and starts nothing", async () => {
        const user = userEvent.setup();

        render(<VoiceModeButton unavailable={REASON} />);
        const button = screen.getByRole("button", { description: REASON, name: "Start hands-free voice mode" });

        // Not `disabled`, which would take it out of the tab order and its reason with it.
        expect(button.getAttribute("aria-disabled")).toBe("true");
        expect(button.hasAttribute("disabled")).toBe(false);

        await user.tab();
        await user.keyboard("{Enter}");
        expect(phase()).toBe("idle");
    });

    it("stops a loop that runs when it becomes unavailable", async () => {
        const user = userEvent.setup();
        const { rerender } = render(<VoiceModeButton />);

        await user.click(screen.getByRole("button", { name: "Start hands-free voice mode" }));
        expect(phase()).toBe("listening");

        rerender(<VoiceModeButton unavailable={REASON} />);
        await waitFor(() => expect(phase()).toBe("idle"));
    });
});

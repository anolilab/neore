// @vitest-environment jsdom

/** The composer's text row while a voice note is recorded. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import ComposerInputArea from "../composer-input-area";

const dictationEnded = vi.hoisted(() => vi.fn());

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("../composer-voice-input", async () => {
    const { useEffect } = await import("react");

    const Dictation = () => {
        useEffect(() => dictationEnded, []);

        return <button type="button">Dictate</button>;
    };

    return { default: Dictation };
});
vi.mock("../composer-tiptap/composer-tiptap-editor", () => {
    return { ComposerTiptapEditor: () => <div data-testid="editor" /> };
});

const area = (recordingBar?: React.ReactNode) => (
    <ComposerInputArea afterTextarea={<button type="button">Hands-free</button>} onChange={() => {}} onSubmit={() => {}} recordingBar={recordingBar} value="" />
);

describe("the composer while a voice note is recorded", () => {
    it("shows the bar, keeps the editor with its state, and ends what else uses the microphone", async () => {
        const { rerender } = render(area());
        const editor = screen.getByTestId("editor");

        await screen.findByRole("button", { name: "Dictate" });

        rerender(area(<div>Recording bar</div>));

        expect(screen.getByText("Recording bar")).toBeTruthy();
        expect(screen.getByTestId("editor")).toBe(editor);
        expect(dictationEnded).toHaveBeenCalledOnce();
        expect(screen.queryByRole("button", { name: "Hands-free" })).toBeNull();

        rerender(area());

        expect(screen.getByTestId("editor")).toBe(editor);
        expect(await screen.findByRole("button", { name: "Dictate" })).toBeTruthy();
    });
});

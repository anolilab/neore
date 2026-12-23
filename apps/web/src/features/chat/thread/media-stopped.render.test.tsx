// @vitest-environment jsdom

/**
 * A media reply its person stopped reads "Stopped" in the thread, in the app's own words, from the mark the backend wrote (`neoreMedia.stopped`):
 * the stored text is plain and untranslated. A running one still shows its loading state.
 */
import MessageContent from "@neore/chat-ui/chat/message-content";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const reply = (parts: unknown[]) => ({ id: "m1", parts, role: "assistant", status: "success" }) as never;

describe("a stopped media reply in the thread", () => {
    it("shows the translated label for the mark, not the stored text", () => {
        render(
            <MessageContent message={reply([{ providerMetadata: { neoreMedia: { numImages: 2, stopped: true } }, text: "Stopped (stored)", type: "text" }])} />,
        );

        expect(screen.getByText("Stopped")).toBeTruthy();
        expect(screen.queryByText("Stopped (stored)")).toBeNull();
    });

    it("shows a reply that was not stopped as it is", () => {
        render(<MessageContent message={reply([{ providerMetadata: { neoreMedia: { numImages: 2 } }, text: "Here is your image", type: "text" }])} />);

        expect(screen.getByText("Here is your image")).toBeTruthy();
    });
});

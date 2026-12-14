import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";

const harness = vi.hoisted(() => {
    return { composerRenders: 0, optionClicks: 0 };
});

vi.mock("@/features/chat/thread/composer", () => {
    return {
        default: ({ compact }: { compact?: boolean }) => {
            harness.composerRenders += 1;

            return (
                <>
                    <input aria-label="Message" data-compact={String(Boolean(compact))} />
                    {/* A popup the composer opens renders outside the bar's box, as the language picker and the phone's options do; it is part of
                        the toolbar, so it is gone once the bar collapses to its compact form. */}
                    {!compact &&
                        createPortal(
                            <button
                                onClick={() => {
                                    harness.optionClicks += 1;
                                }}
                                type="button"
                            >
                                Portaled option
                            </button>,
                            document.body,
                        )}
                </>
            );
        },
    };
});

vi.mock("./landing-chat-provider", () => {
    return { default: ({ children }: { children: ReactNode }) => children };
});

const { default: LandingStickyBar } = await import("./landing-sticky-bar");

describe("the landing page's sticky composer", () => {
    afterEach(() => {
        useChatUIStore.getState().clearComposer();
    });

    it("does not re-render the composer on each keystroke", () => {
        render(<LandingStickyBar visible />);
        harness.composerRenders = 0;

        for (const draft of ["h", "he", "hel", "hell", "hello"]) {
            act(() => useChatUIStore.getState().setComposerText(draft));
        }

        expect(harness.composerRenders).toBe(0);
    });

    it("stays expanded on a click outside while there is a draft, and collapses once it is empty", () => {
        render(<LandingStickyBar visible />);
        fireEvent.focus(screen.getByRole("textbox", { name: "Message" }));
        act(() => useChatUIStore.getState().setComposerText("hello"));

        fireEvent.mouseDown(document.body);

        expect(screen.getByRole("textbox", { name: "Message" }).dataset.compact).toBe("false");

        act(() => useChatUIStore.getState().clearComposer());
        fireEvent.mouseDown(document.body);

        expect(screen.getByRole("textbox", { name: "Message" }).dataset.compact).toBe("true");
    });

    it("does not collapse on a click inside a popup the composer opened outside its box, and still collapses on a real outside click right after", async () => {
        const user = userEvent.setup();

        harness.optionClicks = 0;
        render(<LandingStickyBar visible />);
        await user.click(screen.getByRole("textbox", { name: "Message" }));
        await user.click(screen.getByRole("button", { name: "Portaled option" }));

        expect(harness.optionClicks).toBe(1);
        expect(screen.getByRole("textbox", { name: "Message" }).dataset.compact).toBe("false");

        // Straight away, with no timer in between: the document handler itself clears the mark of the click inside.
        await user.click(document.body);

        expect(screen.getByRole("textbox", { name: "Message" }).dataset.compact).toBe("true");
    });
});

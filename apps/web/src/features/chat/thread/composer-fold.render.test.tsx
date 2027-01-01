import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";

import { ComposerFoldPlace, FoldAway, useComposerFold } from "./composer-fold";

const State = () => <output>{useComposerFold().isFolded ? "folded" : "open"}</output>;

/** A chat 2000px long in a window of 500px, with the message box at its end. */
const Chat = ({ chatId = "a", draft = false, enabled = true }: { chatId?: string; draft?: boolean; enabled?: boolean }) => {
    const viewportRef = useRef<HTMLDivElement>(null);

    return (
        <div>
            <div aria-label="Chat" ref={viewportRef} role="region" tabIndex={-1}>
                <ComposerFoldPlace chatId={chatId} enabled={enabled} viewport={() => viewportRef.current}>
                    <State />
                    <div data-keeps-open={draft || undefined}>
                        <textarea aria-label="Message" data-focus-area="composer" />
                    </div>
                    <button type="button">Stop</button>
                    <FoldAway>
                        <button type="button">Model</button>
                    </FoldAway>
                </ComposerFoldPlace>
            </div>
        </div>
    );
};

const renderChat = (props: Parameters<typeof Chat>[0] = {}) => {
    const view = render(<Chat {...props} />);
    const viewport = screen.getByRole("region", { name: "Chat" });

    Object.defineProperties(viewport, { clientHeight: { value: 500 }, scrollHeight: { value: 2000 } });

    return { ...view, viewport };
};

const scrollTo = (viewport: HTMLElement, top: number, by: "loading" | "reader" = "reader") => {
    if (by === "reader") {
        fireEvent.wheel(viewport);
    }

    fireEvent.scroll(viewport, { target: { scrollTop: top } });
};

const box = () => screen.getByRole("status").textContent;

describe(ComposerFoldPlace, () => {
    it("folds once the reader scrolls away from the end, and takes the hidden controls out of reach", () => {
        const { viewport } = renderChat();

        scrollTo(viewport, 900);

        expect(box()).toBe("folded");
        // eslint-disable-next-line testing-library/no-node-access -- what takes the control out of reach is an attribute of its box
        expect(screen.getByText("Model").closest("[inert]")).not.toBeNull();
    });

    it("stays open for a scroll that is not the reader's, and for a nudge", () => {
        const { viewport } = renderChat();

        scrollTo(viewport, 900, "loading");
        expect(box()).toBe("open");

        scrollTo(viewport, 910);
        expect(box()).toBe("open");
    });

    it("opens again at the end of the chat", () => {
        const { viewport } = renderChat();

        scrollTo(viewport, 900);
        scrollTo(viewport, 1500);

        expect(box()).toBe("open");
    });

    it("opens when the message field takes focus, not when Stop is pressed", async () => {
        const { viewport } = renderChat();

        scrollTo(viewport, 900);
        await userEvent.click(screen.getByRole("button", { name: "Stop" }));
        expect(box()).toBe("folded");

        act(() => screen.getByRole("textbox", { name: "Message" }).focus());
        expect(box()).toBe("open");
    });

    it("stays open over a draft, and opens when one is put in from elsewhere", async () => {
        const { rerender, viewport } = renderChat({ draft: true });

        scrollTo(viewport, 900);
        expect(box()).toBe("open");

        rerender(<Chat />);
        scrollTo(viewport, 600);
        expect(box()).toBe("folded");

        rerender(<Chat draft />);
        await waitFor(() => expect(box()).toBe("open"));
    });

    it("holds the open height until it has opened, so the chat never gets shorter", () => {
        vi.useFakeTimers();

        try {
            const { viewport } = renderChat();
            // eslint-disable-next-line testing-library/no-node-access -- the place has no role of its own, and its height is the point
            const heldHeight = () => (screen.getByRole("status").parentElement as HTMLElement).style.minHeight;

            vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(142);
            scrollTo(viewport, 900);
            expect(heldHeight()).toBe("142px");

            act(() => screen.getByRole("textbox", { name: "Message" }).focus());
            expect(box()).toBe("open");
            expect(heldHeight()).toBe("142px");

            act(() => vi.advanceTimersByTime(300));
            expect(heldHeight()).toBe("");
        } finally {
            vi.useRealTimers();
            vi.restoreAllMocks();
        }
    });

    it("holds the open height while the box still opens, when a slow machine draws it late", async () => {
        vi.useFakeTimers();

        try {
            const { viewport } = renderChat();
            // eslint-disable-next-line testing-library/no-node-access -- as above
            const place = screen.getByRole("status").parentElement as HTMLElement;
            let end = (): void => undefined;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web project's TypeScript lib is older than it
            const finished = new Promise<void>((resolve) => {
                end = resolve;
            });

            vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(142);
            place.getAnimations = () => [{ finished, transitionProperty: "grid-template-rows" } as unknown as CSSTransition];
            scrollTo(viewport, 900);
            act(() => screen.getByRole("textbox", { name: "Message" }).focus());
            await act(async () => await vi.advanceTimersByTimeAsync(300));

            expect(place.style.minHeight).toBe("142px");

            await act(async () => {
                end();
                await vi.advanceTimersByTimeAsync(0);
            });

            expect(place.style.minHeight).toBe("");
        } finally {
            vi.useRealTimers();
            vi.restoreAllMocks();
        }
    });

    it("starts another chat with the box open", () => {
        const { rerender, viewport } = renderChat();

        scrollTo(viewport, 900);
        rerender(<Chat chatId="b" />);

        expect(box()).toBe("open");
    });

    it("folds for paging keys, not for a shortcut or a press in the text", async () => {
        const { viewport } = renderChat();
        const move = (top: number) => fireEvent.scroll(viewport, { target: { scrollTop: top } });

        fireEvent.pointerDown(viewport);
        move(900);
        expect(box()).toBe("open");

        viewport.focus();
        await userEvent.keyboard("{Control>}{ArrowUp}{/Control}");
        move(700);
        expect(box()).toBe("open");

        await userEvent.keyboard("{PageUp}");
        move(500);
        expect(box()).toBe("folded");
    });

    it("never folds where it is off", () => {
        const { viewport } = renderChat({ enabled: false });

        scrollTo(viewport, 900);

        expect(box()).toBe("open");
    });
});

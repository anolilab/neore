// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FC } from "react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import useKeepFocus from "./use-keep-focus";

const Page: FC = () => {
    const frame = useRef<HTMLIFrameElement>(null);

    useKeepFocus(frame);

    return (
        <>
            <textarea aria-label="Message" />
            <div data-testid="area">
                <iframe ref={frame} title="Preview" />
            </div>
        </>
    );
};

const composer = () => screen.getByLabelText("Message");
const frame = () => screen.getByTitle("Preview");
const area = () => screen.getByTestId("area");
// eslint-disable-next-line testing-library/no-node-access -- what has the focus is what this is about, and jsdom matches no `:focus` on a frame
const isFocused = (element: HTMLElement): boolean => document.activeElement === element;
/** What the browser does when a page in a frame focuses itself, or a person goes there. A real one does not for a page that is inert; this one always does. */
const frameTakesFocus = (): void => {
    frame().focus();
    fireEvent(globalThis.window, new Event("blur"));
    vi.advanceTimersByTime(0);
};

beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
    vi.useRealTimers();
});

describe("the focus beside a page that is not ours", () => {
    it("is out of the page's reach while something here has it, and taken back when the page gets it all the same", () => {
        render(<Page />);
        composer().focus();
        expect(frame()).toHaveProperty("inert", true);
        frameTakesFocus();
        expect(isFocused(composer())).toBe(true);
        expect(frame()).toHaveProperty("inert", true);
    });

    it("is out of its reach already when the person presses elsewhere, before anything there has the focus", () => {
        render(<Page />);
        fireEvent.pointerDown(composer());
        expect(frame()).toHaveProperty("inert", true);
    });

    it.each([
        ["the pointer coming there", () => fireEvent.pointerEnter(area())],
        ["the pointer moving there", () => fireEvent.pointerMove(area())],
        ["a tap", () => fireEvent.pointerDown(area())],
        ["Tab", async () => await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).tab()],
    ])("goes to the page with %s", async (_name, go) => {
        render(<Page />);
        composer().focus();
        await go();
        expect(frame()).toHaveProperty("inert", false);
        frameTakesFocus();
        expect(isFocused(frame())).toBe(true);
    });
});

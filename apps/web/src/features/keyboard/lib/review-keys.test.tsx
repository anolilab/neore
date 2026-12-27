/** Which key does what in a diff review, where each move leads, and that a taken key reaches no other shortcut. */

import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { hydrateRoot } from "react-dom/client";
import { useHotkeys } from "react-hotkeys-hook";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ReviewFiles, ReviewMove, ReviewPlace } from "./review-keys";
import { handleReviewKey, nextReviewPlace, reviewActionOf } from "./review-keys";

const press = (key: string, init: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key, ...init });

describe("reviewActionOf", () => {
    it("maps the letters, with Caps Lock too", () => {
        expect(["j", "k", "n", "p", "v", "u", "J"].map((key) => reviewActionOf(press(key), true))).toEqual([
            "nextChange",
            "previousChange",
            "nextFile",
            "previousFile",
            "toggleViewed",
            "nextUnviewed",
            "nextChange",
        ]);
    });

    it.each([
        ["Ctrl", { ctrlKey: true }],
        ["Meta", { metaKey: true }],
        ["Alt", { altKey: true }],
        ["Shift", { shiftKey: true }],
        ["an IME composition", { isComposing: true }],
        ["the key that ends one in Safari", { keyCode: 229 }],
    ])("leaves a letter alone with %s", (_name, init) => {
        expect(reviewActionOf(press("j", init), true)).toBeUndefined();
    });

    it("leaves a handled key, any other key, and the viewed keys without viewed marks alone", () => {
        const handled = press("j", { cancelable: true });

        handled.preventDefault();

        expect(reviewActionOf(handled, true)).toBeUndefined();
        expect(reviewActionOf(press("c"), true)).toBeUndefined();
        expect(reviewActionOf(press("v"), false)).toBeUndefined();
        expect(reviewActionOf(press("u"), false)).toBeUndefined();
    });
});

describe("nextReviewPlace", () => {
    // Two changes, a file without a drawable patch, one change.
    const hunks = [2, 0, 1];
    const files: ReviewFiles = { count: 3, hunksOf: (file) => hunks[file] ?? 0, isViewed: (file) => file === 1 };
    const at = (file: number, hunk: number): ReviewPlace => {
        return { file, hunk };
    };

    it.each<[ReviewMove, ReviewPlace, ReviewPlace | undefined]>([
        ["nextChange", at(-1, -1), at(0, 0)],
        ["nextChange", at(0, -1), at(0, 0)],
        ["nextChange", at(0, 0), at(0, 1)],
        ["nextChange", at(0, 1), at(1, -1)],
        ["nextChange", at(1, -1), at(2, 0)],
        ["nextChange", at(2, 0), undefined],
        ["previousChange", at(2, 0), at(1, -1)],
        ["previousChange", at(1, -1), at(0, 1)],
        ["previousChange", at(0, 1), at(0, 0)],
        ["previousChange", at(0, 0), undefined],
        ["previousChange", at(-1, -1), undefined],
        ["nextFile", at(0, 1), at(1, -1)],
        ["nextFile", at(2, 0), undefined],
        ["previousFile", at(2, 0), at(1, -1)],
        ["previousFile", at(0, 1), undefined],
        ["nextUnviewed", at(0, 0), at(2, -1)],
        ["nextUnviewed", at(2, -1), undefined],
    ])("%s from %o leads to %o", (move, from, to) => {
        expect(nextReviewPlace(move, from, files)).toEqual(to);
    });
});

describe("a shortcut a person bound to the same letter", () => {
    const own = vi.fn();
    const App = () => {
        useHotkeys("j", own);

        return (
            <html lang="en">
                <head />
                <body>
                    <div onKeyDown={(event) => handleReviewKey(event, { count: 2, hunksOf: () => 0 })} role="presentation">
                        {["First", "Second"].map((name) => (
                            <div data-review-file="" key={name}>
                                <button data-review-file-target="" type="button">
                                    {name}
                                </button>
                            </div>
                        ))}
                    </div>
                    <button type="button">Outside</button>
                </body>
            </html>
        );
    };

    afterEach(() => {
        own.mockReset();
    });

    // The app's root is the document itself, where the shortcut manager listens as well.
    it("does not run with the review key, and runs outside the review", async () => {
        Element.prototype.scrollIntoView = vi.fn();
        vi.spyOn(console, "error").mockImplementation(() => {});

        const root = await act(async () => hydrateRoot(document, <App />, { onRecoverableError: () => {} }));
        const user = userEvent.setup();
        const button = (name: string) => screen.getByRole("button", { name });

        await user.click(button("First"));
        await user.keyboard("j");

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(button("Second"));
        expect(own).not.toHaveBeenCalled();

        await user.click(button("Outside"));
        await user.keyboard("j");

        expect(own).toHaveBeenCalledOnce();

        act(() => root.unmount());
    });
});

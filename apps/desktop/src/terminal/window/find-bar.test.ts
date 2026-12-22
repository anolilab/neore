import { describe, expect, it, vi } from "vitest";

import { createFindBar, NO_MATCH } from "./find-bar";

const setup = (found = true) => {
    const target = { clear: vi.fn(), next: vi.fn(() => found), previous: vi.fn(() => found) };
    const view = { clearInput: vi.fn(), focusInput: vi.fn(), focusTerminal: vi.fn(), setOpen: vi.fn(), setStatus: vi.fn() };

    return { bar: createFindBar(target, view), target, view };
};

describe("the terminal find bar", () => {
    it("opens with the cursor in the input, and again only moves the cursor back", () => {
        const { bar, view } = setup();

        bar.open();
        bar.open();

        expect(bar.isOpen()).toBe(true);
        expect(view.setOpen).toHaveBeenLastCalledWith(true);
        expect(view.focusInput).toHaveBeenCalledTimes(2);
    });

    it("searches forward from the current match while typing, and backward on request", () => {
        const { bar, target } = setup();

        bar.open();
        bar.retype("error");
        bar.step("error", false);
        bar.step("error", true);

        expect(target.next).toHaveBeenNthCalledWith(1, "error", { caseSensitive: false, incremental: true });
        expect(target.next).toHaveBeenNthCalledWith(2, "error", { caseSensitive: false, incremental: false });
        expect(target.previous).toHaveBeenCalledWith("error", { caseSensitive: false, incremental: false });
    });

    it("says there is no match, and clears the message once one is found", () => {
        const none = setup(false);

        none.bar.retype("zzz");

        expect(none.view.setStatus).toHaveBeenLastCalledWith(NO_MATCH);

        const some = setup(true);

        some.bar.retype("ok");

        expect(some.view.setStatus).toHaveBeenLastCalledWith("");
    });

    it("clears the highlight instead of searching for empty text", () => {
        const { bar, target } = setup();

        bar.retype("");
        bar.step("", false);

        expect(target.clear).toHaveBeenCalledTimes(2);
        expect(target.next).not.toHaveBeenCalled();
        expect(target.previous).not.toHaveBeenCalled();
    });

    it("searches again with the new case setting", () => {
        const { bar, target } = setup();

        bar.setCaseSensitive(true, "Warn");

        expect(target.next).toHaveBeenCalledWith("Warn", { caseSensitive: true, incremental: true });
    });

    it("closes by dropping the highlight and the typed text and returning to the shell", () => {
        const { bar, target, view } = setup();

        bar.open();
        bar.close();

        expect(bar.isOpen()).toBe(false);
        expect(target.clear).toHaveBeenCalled();
        expect(view.clearInput).toHaveBeenCalled();
        expect(view.setOpen).toHaveBeenLastCalledWith(false);
        expect(view.focusTerminal).toHaveBeenCalled();
    });

    it("does nothing when closed while already closed", () => {
        const { bar, view } = setup();

        bar.close();

        expect(view.focusTerminal).not.toHaveBeenCalled();
        expect(view.setOpen).not.toHaveBeenCalled();
    });
});

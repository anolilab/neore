import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useTabKeys } from "./use-tab-keys";

const handle = vi.fn<(event: KeyboardEvent, onPanel: boolean) => boolean>((event) => event.key === "j");
const Tab = () => {
    const { onKeyDown, root } = useTabKeys(handle);

    return (
        <div data-testid="panel" data-view="" tabIndex={-1}>
            <div onKeyDown={onKeyDown} ref={root} role="presentation">
                <button type="button">Finding</button>
            </div>
        </div>
    );
};
/** Stands for a command a person bound to a letter: the shortcut manager listens on the document. */
const command = vi.fn();

describe("the letters of a tab", () => {
    afterEach(() => {
        document.removeEventListener("keydown", command);
        command.mockClear();
        handle.mockClear();
    });

    it.each(["panel", "finding"])("keep a letter they used from a command bound to it, and leave it any other (on the %s)", async (place) => {
        const user = userEvent.setup();

        render(<Tab />);
        document.addEventListener("keydown", command);
        (place === "panel" ? screen.getByTestId("panel") : screen.getByRole("button", { name: "Finding" })).focus();

        await user.keyboard("j");
        expect(handle).toHaveBeenCalledOnce();
        expect(command).not.toHaveBeenCalled();

        await user.keyboard("x");
        expect(command).toHaveBeenCalledOnce();
    });
});

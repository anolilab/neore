import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/dropdown-menu";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { replayAsListArrow } from "./list-keys";

const keys = { listNext: "ctrl+j", listPrevious: "ctrl+k" };
const listener = (event: KeyboardEvent) => {
    replayAsListArrow(event, keys);
};

beforeEach(() => globalThis.addEventListener("keydown", listener, { capture: true }));
afterEach(() => globalThis.removeEventListener("keydown", listener, { capture: true }));

describe("replayAsListArrow", () => {
    it("moves an open menu's highlight with Ctrl+N and Ctrl+P and with the recorded keys", async () => {
        const user = userEvent.setup();

        render(
            <DropdownMenu>
                <DropdownMenuTrigger>Open</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuItem>First</DropdownMenuItem>
                    <DropdownMenuItem>Second</DropdownMenuItem>
                    <DropdownMenuItem>Third</DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>,
        );

        screen.getByRole("button", { name: "Open" }).focus();
        await user.keyboard("{Enter}");

        const focused = async (name: string) => {
            await waitFor(() => expect(document.activeElement?.textContent).toBe(name));
        };

        await focused("First");
        await user.keyboard("{Control>}n{/Control}");
        await focused("Second");
        await user.keyboard("{Control>}j{/Control}");
        await focused("Third");
        await user.keyboard("{Control>}p{/Control}");
        await focused("Second");
        await user.keyboard("{Control>}k{/Control}");
        await focused("First");
    });

    it("steers the list of an expanded combobox, and leaves the keys alone elsewhere", async () => {
        const user = userEvent.setup();
        const onKeyDown = vi.fn();
        const field = (expanded: boolean) => (
            <input aria-controls="options" aria-expanded={expanded} aria-label="Model" onKeyDown={(event) => onKeyDown(event.key)} role="combobox" />
        );
        const { rerender } = render(field(true));

        await user.click(screen.getByRole("combobox"));
        await user.keyboard("{Control>}n{/Control}");
        expect(onKeyDown).toHaveBeenCalledWith("ArrowDown");
        expect(onKeyDown).not.toHaveBeenCalledWith("n");

        rerender(field(false));
        onKeyDown.mockClear();
        await user.keyboard("{Control>}n{/Control}");
        expect(onKeyDown).toHaveBeenCalledWith("n");
        expect(onKeyDown).not.toHaveBeenCalledWith("ArrowDown");
    });
});

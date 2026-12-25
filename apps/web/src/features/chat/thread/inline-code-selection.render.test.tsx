import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import InlineCodeSelection from "./inline-code-selection";

it("selects the whole inline snippet on a double-click, and only a word in a code block", async () => {
    const user = userEvent.setup();

    render(
        <>
            <div data-message-id="m1">
                <code>pnpm test avatar --watch</code>
                <pre>
                    <code>const block = 1;</code>
                </pre>
            </div>
            <InlineCodeSelection />
        </>,
    );

    await user.dblClick(screen.getByText("pnpm test avatar --watch"));
    expect(globalThis.getSelection()?.toString()).toBe("pnpm test avatar --watch");

    await user.dblClick(screen.getByText("const block = 1;"));
    expect(globalThis.getSelection()?.toString()).not.toBe("const block = 1;");
});

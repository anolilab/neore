/** A covered field whose cover has not loaded yet. On its own, since the other tests load it. */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

import { setHiding } from "../lib/hiding";
import { PrivateField } from "./private";

vi.mock("./cover", async () => await new Promise(() => {}));

const ADDRESS = "ada@example.test";

const Field = () => {
    const [value, setValue] = useState("");

    return (
        <PrivateField label="Email" value={value}>
            <input aria-label="Email" onChange={(event) => setValue(event.target.value)} value={value} />
        </PrivateField>
    );
};

afterEach(() => {
    vi.restoreAllMocks();
    setHiding(false);
});

it("keeps the height a field the server drew was left at, so the button below stays under the press", async () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ height: 44 } as DOMRect);

    const user = userEvent.setup();

    render(<div data-testid="page" />);

    const page = screen.getByTestId("page");

    page.innerHTML = renderToString(<Field />);
    setHiding(true);

    const root = await act(async () => hydrateRoot(page, <Field />));

    await user.type(screen.getByRole("textbox", { name: "Email" }), ADDRESS);
    await user.tab();

    expect(page.outerHTML).toContain("height: 44px");
    expect(page.outerHTML).not.toContain(ADDRESS);
    act(() => root.unmount());
});

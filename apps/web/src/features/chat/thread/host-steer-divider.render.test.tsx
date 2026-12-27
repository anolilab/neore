import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import HostSteerDivider from "./host-steer-divider";

// Unit tests do not compile the Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return { Trans: ({ children }: { children: unknown }) => children };
});

const GO_LEFT = /go \*\*left\*\*/u;

describe("the divider of words added to a turn", () => {
    it("shows the person's words as plain text under a label, never as Markdown or an image", () => {
        const { container } = render(<HostSteerDivider words={"go **left**\n![x](https://example.com/a.png)"} />);

        expect(screen.getByText("You added to the turn")).toBeTruthy();
        expect(screen.getByText(GO_LEFT).textContent).toContain("![x](https://example.com/a.png)");
        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the assertion is about what is not in the DOM
        expect(container.querySelector("img, strong")).toBeNull();
        // Words in a right-to-left language read from the right whatever the page's direction.
        expect(screen.getByText(GO_LEFT).getAttribute("dir")).toBe("auto");
    });
});

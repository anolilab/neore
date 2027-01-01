// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { StatusMessage } from "./status-message";

const mounted: { container: HTMLDivElement; root: Root }[] = [];

const mount = async (ui: React.ReactElement) => {
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.append(container);
    mounted.push({ container, root });

    const render = async (next: React.ReactElement): Promise<void> => {
        await act(async () => {
            root.render(next);
        });
    };

    await render(ui);

    return { container, render };
};

afterEach(async () => {
    for (const { container, root } of mounted) {
        await act(async () => {
            root.unmount();
        });
        container.remove();
    }

    mounted.length = 0;
});

describe("StatusMessage", () => {
    it("is on the page before it has a message, and the message goes into the same element", async () => {
        const { container, render } = await mount(<StatusMessage className="mt-2 text-xs">{false}</StatusMessage>);
        const region = container.querySelector('[role="status"]');

        expect(region).not.toBeNull();
        expect(region?.matches(":empty")).toBe(true);
        // Out of the flow while empty, so it leaves no gap or margin; hidden with display: none it would not be a region yet.
        expect(region?.className).toContain("empty:sr-only");
        expect(region?.className).not.toContain("hidden");

        await render(<StatusMessage className="mt-2 text-xs">Could not save.</StatusMessage>);

        expect(container.querySelector('[role="status"]')).toBe(region);
        expect(region?.textContent).toBe("Could not save.");
        expect(region?.matches(":empty")).toBe(false);

        await render(<StatusMessage className="mt-2 text-xs">{null}</StatusMessage>);

        expect(container.querySelector('[role="status"]')).toBe(region);
        expect(region?.matches(":empty")).toBe(true);
    });

    it("renders the element it is asked for and passes other attributes on", async () => {
        const { container } = await mount(
            <StatusMessage as="div" id="note">
                Waiting
            </StatusMessage>,
        );
        const region = container.querySelector("#note");

        expect(region?.tagName).toBe("DIV");
        expect(region?.getAttribute("role")).toBe("status");
    });
});

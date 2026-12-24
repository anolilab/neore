// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { Button } from "./button";
import { Tooltip, TooltipTrigger } from "./tooltip";

const mounted: HTMLDivElement[] = [];

const mount = async (ui: React.ReactElement): Promise<HTMLDivElement> => {
    const container = document.createElement("div");

    document.body.append(container);
    mounted.push(container);

    await act(async () => {
        createRoot(container).render(ui);
    });

    return container;
};

afterEach(() => {
    for (const container of mounted) {
        container.remove();
    }

    mounted.length = 0;
});

describe("TooltipTrigger", () => {
    it("keeps its children when it renders as another element, so the control has its name", async () => {
        const root = await mount(
            <Tooltip>
                <TooltipTrigger render={<Button type="button" />}>Open terminal</TooltipTrigger>
            </Tooltip>,
        );

        expect(root.querySelector("button")?.textContent).toBe("Open terminal");
    });

    it("keeps the rendered element's own content when it has no children", async () => {
        const root = await mount(
            <Tooltip>
                <TooltipTrigger render={<button type="button">Own label</button>} />
            </Tooltip>,
        );

        expect(root.querySelector("button")?.textContent).toBe("Own label");
    });

    it("renders its children in a plain trigger", async () => {
        const root = await mount(
            <Tooltip>
                <TooltipTrigger>Hover me</TooltipTrigger>
            </Tooltip>,
        );

        expect(root.querySelector("button")?.textContent).toBe("Hover me");
    });
});

// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { Button } from "./button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./collapsible";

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

describe("CollapsibleTrigger", () => {
    it("keeps its children when it renders as another element, so the button has its name", async () => {
        const root = await mount(
            <Collapsible>
                <CollapsibleTrigger render={<Button type="button" />}>Camera controls</CollapsibleTrigger>
                <CollapsibleContent>Inside</CollapsibleContent>
            </Collapsible>,
        );

        expect(root.querySelector("button")?.textContent).toBe("Camera controls");
    });

    it("keeps the rendered element's own content when it has no children", async () => {
        const root = await mount(
            <Collapsible>
                <CollapsibleTrigger render={<button type="button">Own label</button>} />
                <CollapsibleContent>Inside</CollapsibleContent>
            </Collapsible>,
        );

        expect(root.querySelector("button")?.textContent).toBe("Own label");
    });

    it("renders its children in a plain trigger", async () => {
        const root = await mount(
            <Collapsible>
                <CollapsibleTrigger>Toggle</CollapsibleTrigger>
                <CollapsibleContent>Inside</CollapsibleContent>
            </Collapsible>,
        );

        expect(root.querySelector("button")?.textContent).toBe("Toggle");
    });
});

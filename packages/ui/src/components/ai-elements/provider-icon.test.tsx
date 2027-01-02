// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ProviderIcon } from "./provider-icon";

// React only batches updates inside `act` when this flag is set.
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const draw = (...icons: (string | null)[]): HTMLElement => {
    const container = document.createElement("div");

    document.body.append(container);
    act(() => {
        createRoot(container).render(icons.map((icon) => <ProviderIcon key={icon} provider="Acme" providerIcon={icon} />));
    });

    return container;
};
const sheets = () => document.querySelectorAll("[id=icon-sprite-sheet]");

describe("ProviderIcon", () => {
    beforeEach(() => {
        document.body.replaceChildren();
    });

    it("brings the sheet of logos with the first one drawn, and only once", () => {
        const href = draw("anthropic", "openai").querySelector("use")?.getAttribute("href") ?? "";

        draw("google");

        expect(sheets()).toHaveLength(1);
        expect(sheets()[0]?.querySelector(href)).not.toBeNull();
    });

    it("leaves a page with initials alone without the sheet", () => {
        draw(null, "not-a-provider");

        expect(sheets()).toHaveLength(0);
    });
});

import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import PromptOriginNote from "./prompt-origin-note";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const partOf = (origin: object) => {
    return { providerMetadata: { neore: { origin } }, text: "hello", type: "text" };
};

it("names the key, and says of what this app does not know that nobody typed it", () => {
    const { container, rerender } = render(<PromptOriginNote parts={[partOf({ kind: "api_key", name: "CI" })]} />);

    expect(screen.getByText("Sent with the API key “CI”")).toBeDefined();
    rerender(<PromptOriginNote parts={[partOf({ kind: "schedule" })]} />);
    expect(screen.getByText("Not typed by you")).toBeDefined();
    rerender(<PromptOriginNote parts={[{ text: "hello", type: "text" }]} />);
    expect(container.textContent).toBe("");
});

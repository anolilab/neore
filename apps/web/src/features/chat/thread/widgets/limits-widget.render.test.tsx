import type { LimitsOutput } from "@neore/backend/chat/limits-output";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import LimitsWidget from "./limits-widget";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const LEFT: LimitsOutput = {
    codingAgents: { state: "unknown" },
    credits: { cap: 500, left: 299, state: "available", used: 201 },
    limits: [
        { cap: 1000, left: 0, limit: "messages", resetsAt: Date.UTC(2026, 11, 26), state: "used_up", used: 1000 },
        { limit: "images", state: "unknown" },
        { limit: "deepResearch", state: "unlimited" },
    ],
    space: "organization",
    subAgents: { canStartNow: 0, maxAtOnce: 3, reason: "At most 3 sub-agents can run at once.", running: 3, state: "refused" },
};

const valueOf = (label: string): string | null | undefined => screen.getByText(label).nextElementSibling?.textContent;

describe("LimitsWidget", () => {
    it("shows what is left, and never a number for a limit that could not be read or has no cap", () => {
        render(<LimitsWidget output={LEFT} />);

        expect(valueOf("Text messages")).toBe("0 of 1,000 left");
        expect(valueOf("Images")).toBe("Unknown");
        expect(valueOf("Deep research")).toBe("Unlimited");
        expect(valueOf("Credits")).toBe("299 of 500 left");
        expect(valueOf("Sub-agents")).toBe("Not available now");
        expect(screen.getByText("At most 3 sub-agents can run at once.")).toBeTruthy();
    });

    it("says why the numbers are missing in a chat other people can read", () => {
        render(
            <LimitsWidget
                output={{
                    ...LEFT,
                    credits: { state: "available" },
                    limits: [{ limit: "messages", state: "available" }],
                    numbersWithheld: true,
                    subAgents: { state: "available" },
                }}
            />,
        );

        expect(valueOf("Text messages")).toBe("Available");
        expect(valueOf("Sub-agents")).toBe("Available");
        expect(screen.getByText("The numbers are left out because other people can read this chat.")).toBeTruthy();
    });
});

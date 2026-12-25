/** Where a coding agent on a computer went on by itself, between two messages. */

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import OwnTurnDivider from "./own-turn-divider";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

describe("OwnTurnDivider", () => {
    it("is a separator that names the agent, so nobody is said to have typed what follows", () => {
        render(<OwnTurnDivider part={{ agentLabel: "Claude Code" }} />);

        expect(screen.getByRole("separator").getAttribute("aria-label")).toBe("Claude Code continued on its own");
    });
});

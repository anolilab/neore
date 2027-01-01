/** The line under a coding agent's reply that changed files: what was checked after the last change, never more than the backend said. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import HostCheckLine from "./host-check-line";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

describe("the check line", () => {
    it.each([
        ["passed", ["pnpm test"], "Check passed after the last file change: pnpm test"],
        ["failed", ["tsc", "eslint"], "Check failed after the last file change: tsc, eslint"],
        ["unknown", ["pnpm test"], "Check result not known after the last file change: pnpm test"],
        ["none", [], "No check seen after the last file change."],
    ] as const)("words %s", (result, labels, line) => {
        const { container } = render(<HostCheckLine check={{ labels: [...labels], result }} />);

        expect(container.textContent).toBe(line);
    });

    it("says nothing for a result it does not know", () => {
        render(<HostCheckLine check={{ labels: ["pnpm test"], result: "skipped" as never }} />);

        expect(screen.queryByText("pnpm test")).toBeNull();
    });
});

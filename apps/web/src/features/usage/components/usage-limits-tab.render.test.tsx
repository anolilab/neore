import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LimitGroup, LimitRow } from "@/features/settings/hooks/use-usage-limits";

import UsageLimitsTab from "./usage-limits-tab";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const hook = vi.hoisted(() => {
    return { useUsageLimits: vi.fn() };
});

vi.mock("@/features/settings/hooks/use-usage-limits", () => hook);
// Covered by its own test.
vi.mock("./agent-resets", () => {
    return { default: () => null };
});
vi.mock("./open-resets", () => {
    return { default: () => null };
});

const NOW = Date.UTC(2026, 11, 11, 9, 0, 0);
const HOUR = 60 * 60 * 1000;
const LEGEND = "The line on a bar is where even use would be by now.";

const show = (rows: Partial<LimitRow>[], overrides: Record<string, boolean> = {}): void => {
    const group: LimitGroup = {
        agent: { key: "a", label: "Claude Code" },
        id: "a",
        rows: rows.map((row, position) => {
            return { key: String(position), label: `Limit ${String(position + 1)}`, ...row };
        }),
        title: "Claude Code",
    };

    hook.useUsageLimits.mockReturnValue({
        agentsFailed: false,
        creditsFailed: false,
        failed: false,
        groups: rows.length > 0 ? [group] : [],
        hasAgentQuotas: true,
        isUnlimited: false,
        noAgentReport: false,
        now: NOW,
        pending: false,
        ...overrides,
    });
    render(<UsageLimitsTab />);
};

beforeEach(() => {
    vi.clearAllMocks();
});

describe("UsageLimitsTab", () => {
    it("says what is left, in words and as a bar, and when it is full again", () => {
        show([{ detail: "5 of 20 used", left: 0.75, resets: "Resets 12:00 PM", resetsAt: NOW + 3 * HOUR, windowMs: 24 * HOUR }]);

        const group = within(screen.getByRole("region", { name: "Claude Code" }));

        expect(group.getByText("75% left")).toBeDefined();
        expect(group.getByRole("meter", { name: "Limit 1" }).getAttribute("aria-valuenow")).toBe("75");
        expect(group.getByText("5 of 20 used · Used slower than time passes · Resets 12:00 PM · in 3 hours")).toBeDefined();
        expect(screen.getByText(LEGEND)).toBeDefined();
    });

    it("explains the line only when a bar has one", () => {
        // Reached, without a share, and without the length of its window: none of them has a pace.
        show([
            { left: 0, resetsAt: NOW + HOUR, state: "Limit reached", windowMs: 5 * HOUR },
            { resetsAt: NOW + HOUR, state: "Almost reached", windowMs: 5 * HOUR },
            { left: 0.3, resetsAt: NOW + HOUR },
        ]);

        expect(screen.queryByText("than time passes", { exact: false })).toBeNull();
        expect(screen.queryByText(LEGEND)).toBeNull();
        expect(screen.getByRole("meter", { name: "Limit 1" }).getAttribute("aria-valuetext")).toBe("Limit reached");
        // Nothing to draw a bar from.
        expect(screen.queryByRole("meter", { name: "Limit 2" })).toBeNull();
        expect(screen.getByText("Almost reached")).toBeDefined();
    });

    it("says where a browser's reader finds the plans of the coding agents", () => {
        show([], { hasAgentQuotas: false });
        expect(screen.getByText("In the desktop app, the plans of your coding agents show here too.")).toBeDefined();
    });

    it("says that it is loading", () => {
        show([], { pending: true });
        expect(screen.getByRole("status").textContent).toBe("Loading");
    });

    it("says so when the limits cannot be read", () => {
        show([], { failed: true });
        expect(screen.getByRole("alert").textContent).toBe("Could not load your limits.");
    });

    it("keeps the limits it has when the credits cannot be read", () => {
        show([{ left: 0.75 }], { creditsFailed: true });
        expect(screen.getByRole("alert").textContent).toBe("Could not load your credits.");
        expect(screen.getByText("75% left")).toBeDefined();
    });

    it("says so when there are none", () => {
        show([], { isUnlimited: true });
        expect(screen.getByText("Your account has no daily limits.")).toBeDefined();
    });
});

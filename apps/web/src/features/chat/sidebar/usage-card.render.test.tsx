import { render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LimitGroup } from "@/features/settings/hooks/use-usage-limits";
import LimitsWindow from "@/features/usage/components/limits-window";

import UsageCard from "./usage-card";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, search, to, ...props }: { children: ReactNode; search: Record<string, string>; to: string }) => (
            <a href={`${to}?${new URLSearchParams(search).toString()}`} {...props}>
                {children}
            </a>
        ),
    };
});
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});

const hook = vi.hoisted(() => {
    return { useUsageLimits: vi.fn() };
});

vi.mock("@/features/settings/hooks/use-usage-limits", () => hook);

const NOW = Date.UTC(2026, 11, 11, 9, 0, 0);
const HOUR = 60 * 60 * 1000;

const groups: LimitGroup[] = [
    {
        agent: { key: "claude", label: "Claude Code" },
        id: "claude",
        rows: [
            { key: "a", label: "5-hour limit", left: 0.14, resetsAt: NOW + 2 * HOUR, windowMs: 5 * HOUR },
            { key: "b", label: "Weekly limit", state: "Within the limit" },
        ],
        title: "Claude Code",
    },
    {
        id: "daily",
        rows: [{ detail: "88 of 500 used", key: "text", label: "Text messages", left: 0.824, remaining: "412 of 500 left", resetsAt: NOW + 15 * HOUR }],
        title: "Daily limits",
    },
];

const show = (overrides: Record<string, unknown> = {}): void => {
    hook.useUsageLimits.mockReturnValue({ errors: [], groups, now: NOW, pending: false, ...overrides });
    render(<UsageCard />);
};

beforeEach(() => {
    vi.clearAllMocks();
});

describe("UsageCard", () => {
    it("shows what is left of the limit that runs out first, and leads to the limits", () => {
        show();

        const link = screen.getByRole("link");

        expect(link.textContent).toBe("14%Usage");
        expect(link.getAttribute("href")).toBe("/usage?view=limits");
    });

    it("waits for every source, and is not there without a limit", () => {
        show({ pending: true });
        show({ groups: [] });
        expect(screen.queryByRole("link")).toBeNull();
    });
});

describe("LimitsWindow", () => {
    it("shows every limit with what is left, and when an agent's resets", () => {
        render(<LimitsWindow errors={[]} groups={groups} now={NOW} />);

        const claude = within(screen.getByRole("region", { name: "Claude Code" }));

        expect(claude.getByRole("meter", { name: "5-hour limit" }).getAttribute("aria-valuetext")).toBe("14% left");
        expect(claude.getByText("Resets in 2 hours")).toBeDefined();
        // No share, so no bar.
        expect(claude.getAllByRole("meter")).toHaveLength(1);
        expect(claude.getByText("Within the limit")).toBeDefined();

        const today = within(screen.getByRole("region", { name: "Today" }));

        expect(today.getByText("412 of 500 left")).toBeDefined();
        expect(today.queryByText("Resets", { exact: false })).toBeNull();
    });

    it("says what could not be read", () => {
        render(<LimitsWindow errors={["Could not load your credits."]} groups={groups} now={NOW} />);
        expect(screen.getByText("Could not load your credits.")).toBeDefined();
    });
});

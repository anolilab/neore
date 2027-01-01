import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LimitGroup, LimitRow } from "@/features/settings/hooks/use-usage-limits";
import type { NativeAgentWindowUse } from "@/lib/native/agent-usage-window";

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
    return { useAgentUsageWindow: vi.fn((): unknown[] => []), useUsageLimits: vi.fn() };
});

vi.mock("@/features/settings/hooks/use-usage-limits", () => hook);
vi.mock("../hooks/use-agent-usage-window", () => hook);
// Covered by its own test.
vi.mock("./agent-resets", () => {
    return { default: () => null };
});
vi.mock("./open-resets", () => {
    return { default: () => null };
});

const NOW = Date.UTC(2026, 11, 11, 9, 0, 0);
const HOUR = 60 * 60 * 1000;
/** 80% in five hours: the rest lasts for an hour and a quarter from nine, in whatever zone the test runs. */
const EMPTY_AT_A_QUARTER_PAST = /^At this pace, empty by \d+:15\s[AP]M · in 5 hours$/;
const ON_THIS_COMPUTER = /^On this computer/;
const WITH_TIMES = /^On this computer, since about \d+:00\s[AP]M, until about \d+:00\s[AP]M: 12\.3M tokens, about \$14 at list prices$/;
const UNPRICED = /price unknown$/;
const LEGEND = "The line on a bar is where even use would be by now.";

const show = (rows: Partial<LimitRow>[], overrides: Record<string, unknown> = {}): void => {
    const group: LimitGroup = {
        agent: { key: "a", label: "Claude Code" },
        id: "a",
        rows: rows.map((row, position) => {
            return { key: String(position), label: `Limit ${String(position + 1)}`, ...row };
        }),
        title: "Claude Code",
    };

    hook.useUsageLimits.mockReturnValue({
        errors: [],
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
    hook.useAgentUsageWindow.mockReturnValue([]);
});

describe("UsageLimitsTab", () => {
    it("says what is left, in words and as a bar, and when it is full again", () => {
        show([{ detail: "5 of 20 used", left: 0.75, resets: "Resets 12:00 PM", resetsAt: NOW + 3 * HOUR, windowMs: 24 * HOUR }]);

        const group = within(screen.getByRole("region", { name: "Claude Code" }));

        expect(group.getByText("75% left")).toBeDefined();
        expect(group.getByRole("meter", { name: "Limit 1" }).getAttribute("aria-valuenow")).toBe("75");
        expect(group.getByText("5 of 20 used · At this pace, it lasts until the reset · Resets 12:00 PM · in 3 hours")).toBeDefined();
        expect(screen.getByText(LEGEND)).toBeDefined();
    });

    it("says when a limit is empty that is used too fast, and nothing of one that is not used", () => {
        show([
            { left: 0.2, resetsAt: NOW + 5 * HOUR, windowMs: 10 * HOUR },
            { left: 1, resetsAt: NOW + 5 * HOUR, windowMs: 10 * HOUR },
        ]);

        expect(screen.getAllByText("At this pace", { exact: false }).map((note) => note.textContent)).toEqual([expect.stringMatching(EMPTY_AT_A_QUARTER_PAST)]);
    });

    it("explains the line only when a bar has one", () => {
        // Reached, without a share, and without the length of its window: none of them has a pace.
        show([
            { left: 0, resetsAt: NOW + HOUR, state: "Limit reached", windowMs: 5 * HOUR },
            { resetsAt: NOW + HOUR, state: "Almost reached", windowMs: 5 * HOUR },
            { left: 0.3, resetsAt: NOW + HOUR },
        ]);

        expect(screen.queryByText("At this pace", { exact: false })).toBeNull();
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
        show([], { errors: ["Could not load your limits."] });
        expect(screen.getByRole("alert").textContent).toBe("Could not load your limits.");
    });

    it("keeps the limits it has when the credits cannot be read", () => {
        show([{ left: 0.75 }], { errors: ["Could not load your credits."] });
        expect(screen.getByRole("alert").textContent).toBe("Could not load your credits.");
        expect(screen.getByText("75% left")).toBeDefined();
    });

    it("says so when there are none", () => {
        show([], { isUnlimited: true });
        expect(screen.getByText("Your account has no daily limits.")).toBeDefined();
    });
});

describe("what the agents used in the window", () => {
    const FIVE_HOURS: Partial<LimitRow> = { key: "plan:five_hour", label: "5-hour limit", left: 0.4, resetsAt: NOW + HOUR, windowMs: 5 * HOUR };
    const use = (more: Partial<NativeAgentWindowUse> = {}): NativeAgentWindowUse => {
        return {
            agent: "claude",
            from: NOW - 4 * HOUR,
            ids: ["a"],
            isPartial: false,
            limit: { id: "a", meter: "five_hour", pool: "plan" },
            models: [
                { costMicrodollars: 12_100_000, model: "claude-opus-5-6", tokens: 11_000_000 },
                { costMicrodollars: 1_900_000, model: "claude-sonnet-5-6", tokens: 1_300_000 },
            ],
            to: NOW + HOUR,
            ...more,
        };
    };

    it("stands under the limit whose window it is, after its bar, and opens to the models", async () => {
        const user = userEvent.setup();

        hook.useAgentUsageWindow.mockReturnValue([use()]);
        show([{ label: "Weekly limit", left: 0.7, resetsAt: NOW + 48 * HOUR, windowMs: 168 * HOUR }, FIVE_HOURS]);

        const limit = within(screen.getAllByRole("listitem")[1]!);
        const line = limit.getByRole("button", { name: "On this computer, in this window: 12.3M tokens, about $14 at list prices" });
        const meter = limit.getByRole("meter", { name: "5-hour limit" });

        // A screen reader hears what is left of the plan first.
        expect(meter.compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(meter.getAttribute("aria-valuetext")).toBe("40% left");
        expect(screen.queryByText("$12.10")).toBeNull();

        await user.click(line);
        expect(screen.getByText("$12.10")).toBeDefined();
        expect(screen.getByText("1.3M tokens")).toBeDefined();
    });

    it("names its times where the agent did not say when the window ends, whatever other limits of five hours there are", () => {
        hook.useAgentUsageWindow.mockReturnValue([use({ limit: undefined })]);
        show([{ ...FIVE_HOURS, key: "one_model:five_hour" }]);

        expect(screen.getByRole("button", { name: ON_THIS_COMPUTER }).textContent).toMatch(WITH_TIMES);
        expect(within(screen.getByRole("listitem")).queryByRole("button")).toBeNull();
    });

    it.each([
        ["a part of the price", 13_990_000, "at least $13.99 at list prices"],
        ["all of it", undefined, "price unknown"],
    ])("says so when %s is missing, and when logs were unread", (_name, costMicrodollars, words) => {
        hook.useAgentUsageWindow.mockReturnValue([
            use({
                isPartial: true,
                models: [
                    { costMicrodollars, model: "claude-opus-5-6", tokens: 1000 },
                    { model: "other", tokens: 500 },
                ],
            }),
        ]);
        show([FIVE_HOURS]);

        expect(screen.getByRole("button", { name: `On this computer, in this window: 1.5K tokens, ${words}` })).toBeDefined();
        expect(screen.getByText("Some of the logs could not be read, so it may be more.")).toBeDefined();
    });

    it("has a place in the card without that limit, and one of its own without a card", () => {
        hook.useAgentUsageWindow.mockReturnValue([use(), use({ agent: "codex", ids: [], models: [{ model: "gpt-6.2-sol", tokens: 5 }] })]);
        show([{ label: "Weekly limit", left: 0.7 }]);

        expect(within(screen.getByRole("region", { name: "Claude Code" })).getByRole("button", { name: WITH_TIMES })).toBeDefined();
        expect(within(screen.getByRole("region", { name: "Codex" })).getByRole("button", { name: UNPRICED })).toBeDefined();
    });
});

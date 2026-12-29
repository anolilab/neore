import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { NativeAgentQuota } from "@/lib/native/agent-quotas";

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

const NOW = Date.UTC(2026, 11, 11, 9, 0, 0);
const RESET_NOTE = /^5 of 20 used · Used slower than time passes · Resets .* · in 3 hours$/;
const HOUR = 60 * 60 * 1000;

const answer = (overrides: Partial<Record<"agents" | "daily" | "hasAgentQuotas" | "limits", unknown>> = {}) => {
    return {
        agents: { data: undefined, isError: false },
        balance: undefined,
        daily: [],
        hasAgentQuotas: false,
        limits: { data: {}, isError: false, isPending: false },
        now: NOW,
        organization: undefined,
        ...overrides,
    };
};

const agent = (meter: Partial<NativeAgentQuota["pools"][number]["meters"][number]>) => {
    return {
        agents: {
            data: [{ agentKey: "a", agentLabel: "Claude Code", at: NOW, id: "a", pools: [{ meters: [{ label: "Weekly limit", ...meter }] }] }],
            isError: false,
        },
        hasAgentQuotas: true,
    };
};

beforeEach(() => {
    hook.useUsageLimits.mockReturnValue(answer());
});

describe("UsageLimitsTab", () => {
    it("says what is left, in words and as a bar, and when it is full again", () => {
        hook.useUsageLimits.mockReturnValue(answer({ daily: [{ capacity: 20, label: "Images", remaining: 15, resetsAt: NOW + 3 * HOUR }] }));
        render(<UsageLimitsTab />);

        const daily = within(screen.getByRole("region", { name: "Daily limits" }));

        expect(daily.getByText("75% left")).toBeDefined();
        expect(daily.getByRole("meter", { name: "Images" }).getAttribute("aria-valuenow")).toBe("75");
        expect(daily.getByText(RESET_NOTE)).toBeDefined();
    });

    it("marks where even use would be, and says when a limit is used faster than that", () => {
        hook.useUsageLimits.mockReturnValue(answer(agent({ resetsAt: NOW + 4 * HOUR, usedPercent: 70, windowMs: 5 * HOUR })));

        render(<UsageLimitsTab />);

        expect(screen.getByText("Used faster than time passes", { exact: false })).toBeDefined();
        expect(screen.getByText("The line on a bar is where even use would be by now.")).toBeDefined();
    });

    it("says nothing of the pace for a window whose length the agent did not say", () => {
        hook.useUsageLimits.mockReturnValue(answer(agent({ resetsAt: NOW + 4 * HOUR, usedPercent: 70 })));

        render(<UsageLimitsTab />);

        expect(screen.queryByText("than time passes", { exact: false })).toBeNull();
        expect(screen.queryByText("The line on a bar", { exact: false })).toBeNull();
    });

    it("calls a limit reached when the agent does, whatever share it reports", () => {
        hook.useUsageLimits.mockReturnValue(answer(agent({ status: "exceeded", usedPercent: 97 })));
        render(<UsageLimitsTab />);

        expect(screen.getByText("Limit reached")).toBeDefined();
        expect(screen.getByRole("meter", { name: "Weekly limit" }).getAttribute("aria-valuenow")).toBe("0");
    });

    it("draws no bar for a limit without a share", () => {
        hook.useUsageLimits.mockReturnValue(answer(agent({ status: "warning" })));
        render(<UsageLimitsTab />);

        expect(screen.getByText("Almost reached")).toBeDefined();
        expect(screen.queryByRole("meter")).toBeNull();
    });

    it("says where a browser's reader finds the plans of the coding agents", () => {
        render(<UsageLimitsTab />);
        expect(screen.getByText("In the desktop app, the plans of your coding agents show here too.")).toBeDefined();
    });

    it("says so when the limits cannot be read, and when there are none", () => {
        hook.useUsageLimits.mockReturnValue(answer({ limits: { data: undefined, isError: true, isPending: false } }));

        const { rerender } = render(<UsageLimitsTab />);

        expect(screen.getByRole("alert").textContent).toBe("Could not load your limits.");

        hook.useUsageLimits.mockReturnValue(answer({ limits: { data: null, isError: false, isPending: false } }));
        rerender(<UsageLimitsTab />);
        expect(screen.getByText("Your account has no daily limits.")).toBeDefined();
    });
});

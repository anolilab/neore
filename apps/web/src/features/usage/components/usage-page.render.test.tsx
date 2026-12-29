import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UsageView } from "../lib/usage-view";
import UsagePage from "./usage-page";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)),
    };
});

vi.mock("@tanstack/react-router", () => {
    return { Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a> };
});

vi.mock("@neore/ai/models", () => {
    return {
        MODEL_LOOKUP: new Map([
            ["anthropic/claude-a", { displayProvider: "Anthropic", name: "Claude A" }],
            ["openai/gpt-a", { displayProvider: "OpenAI", name: "GPT A" }],
        ]),
    };
});

vi.mock("@/features/settings/hooks/use-usage-backfill", () => {
    return {
        useUsageBackfill: () => {
            return { backfilling: false };
        },
    };
});
vi.mock("@/features/settings/components/chat/usage-skill-breakdown", () => {
    return { default: () => <p>skills</p> };
});
vi.mock("@/features/settings/components/chat/usage-project-breakdown", () => {
    return { default: () => <p>projects</p> };
});

vi.mock("@neore/backend/api", () => {
    return { api: { saas: { usage_functions: { getMyUsageByDay: "getMyUsageByDay" } } } };
});

const gateway = vi.hoisted(() => {
    return { fetch: vi.fn() };
});

vi.mock("@/lib/lunora/crpc", () => {
    return { useAction: () => gateway.fetch };
});

// "Today" is the 11th of December 2026, UTC.
vi.mock("@/lib/reference-time", () => {
    return { referenceNow: () => Date.UTC(2026, 11, 11, 9, 0, 0) };
});

const DEC_10_ROW = /Dec 10, 2026 .*\$1\.00.*\$0\.25.*\$1\.25/;

const rows = [
    { completionTokens: 100, costMicrodollars: 3_000_000, date: "2026-12-09", modelId: "anthropic/claude-a", promptTokens: 900, requestCount: 4 },
    { completionTokens: 50, costMicrodollars: 1_000_000, date: "2026-12-10", modelId: "openai/gpt-a", promptTokens: 450, requestCount: 2 },
    { completionTokens: 10, costMicrodollars: 250_000, date: "2026-12-10", modelId: "other-maker/model", promptTokens: 90, requestCount: 1 },
];

const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

// The route keeps the tab in the address.
const Page = () => {
    const [view, setView] = useState<UsageView>("cost");

    return <UsagePage onViewChange={setView} view={view} />;
};

beforeEach(() => {
    gateway.fetch.mockReset();
    gateway.fetch.mockImplementation(async ({ days }: { days: number }) => {
        return { days, rows };
    });
});

describe("UsagePage", () => {
    it("shows the total, the makers with their share, the models and a table with the same numbers", async () => {
        render(<Page />, { wrapper });

        expect(screen.getByRole("status")).toBeDefined();
        expect(await screen.findByText("$4.25")).toBeDefined();
        expect(screen.getByText("in 7 requests")).toBeDefined();

        // The makers, largest first, each with amount and share.
        const makers = within(screen.getAllByRole("list")[0] as HTMLElement).getAllByRole("listitem");

        expect(makers.map((item) => item.textContent)).toEqual([
            expect.stringContaining("Anthropic$3.0071%"),
            expect.stringContaining("OpenAI$1.0024%"),
            expect.stringContaining("Other$0.256%"),
        ]);

        // A picture of the chart, and a table that carries what it draws.
        const table = screen.getByRole("table");

        expect(within(table).getByRole("row", { name: DEC_10_ROW })).toBeDefined();
        expect(within(table).getAllByRole("row")).toHaveLength(1 + 30);
        expect(screen.getByRole("meter", { name: "Claude A: share of the total" }).getAttribute("aria-valuenow")).toBe("71");
        // A model the catalogue does not know shows under its id.
        expect(screen.getByText("other-maker/model")).toBeDefined();
    });

    it("moves through the days with the arrow keys and turns the numbers to the picked day", async () => {
        const user = userEvent.setup();

        render(<Page />, { wrapper });

        const chart = await screen.findByRole("img", { name: "Cost per day" });

        chart.focus();
        await user.keyboard("{End}");
        expect(screen.getByRole("status").textContent).toBe("Dec 11, 2026: $0.00 (Anthropic $0.00, OpenAI $0.00, Other $0.00)");

        await user.keyboard("{ArrowLeft}");
        expect(screen.getByRole("status").textContent).toBe("Dec 10, 2026: $1.25 (Anthropic $0.00, OpenAI $1.00, Other $0.25)");
        // What everybody sees says the same: the day's total, and each maker's amount and share of it.
        expect(screen.getByText("Dec 10, 2026", { selector: "p" })).toBeDefined();
        expect(
            within(screen.getAllByRole("list")[0] as HTMLElement)
                .getAllByRole("listitem")
                .map((item) => item.textContent),
        ).toEqual(["Anthropic$0.000%", "OpenAI$1.0080%", "Other$0.2520%"]);

        // The models turn with it, and none of them leaves its place.
        const models = within(screen.getByRole("region", { name: "Models" }));

        expect(models.getByText("Dec 10, 2026")).toBeDefined();
        expect(models.getAllByRole("meter").map((meter) => meter.getAttribute("aria-label"))).toEqual([
            "Claude A: share of the total",
            "GPT A: share of the total",
            "other-maker/model: share of the total",
        ]);
        expect(models.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
            expect.stringContaining("0%$0.000 Tokens"),
            expect.stringContaining("80%$1.00500 Tokens"),
            expect.stringContaining("20%$0.25100 Tokens"),
        ]);

        await user.keyboard("{Home}");
        expect(screen.getByRole("status").textContent).toContain("Nov 12, 2026: $0.00");

        // Leaving the chart brings the whole period back.
        await user.tab();
        expect(screen.getByRole("status").textContent).toBe("");
        expect(screen.getByText("$4.25")).toBeDefined();
    });

    it("draws 90 days in weeks, and keeps every day in the table", async () => {
        const user = userEvent.setup();

        render(<Page />, { wrapper });
        await screen.findByText("$4.25");
        await user.click(screen.getByRole("button", { name: "90 days" }));

        const chart = await screen.findByRole("img", { name: "Cost per week" });

        chart.focus();
        await user.keyboard("{End}");
        expect(screen.getByRole("status").textContent).toBe("Dec 5 to Dec 11: $4.25 (Anthropic $3.00, OpenAI $1.00, Other $0.25)");
        expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(1 + 90);
    });

    it("reads the chosen period from the gateway again", async () => {
        const user = userEvent.setup();

        render(<Page />, { wrapper });
        await screen.findByText("$4.25");
        expect(gateway.fetch).toHaveBeenCalledWith({ days: 30 });

        await user.click(screen.getByRole("button", { name: "7 days" }));
        await waitFor(() => expect(gateway.fetch).toHaveBeenCalledWith({ days: 7 }));
        expect(await screen.findByText("$4.25")).toBeDefined();
        expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(1 + 7);
    });

    it.each([
        [8_500_000, "in 7 requests · about as much as in the 30 days before"],
        [6_375_000, "in 7 requests · 100% more than in the 30 days before"],
        [12_750_000, "in 7 requests · 50% less than in the 30 days before"],
        // Nothing before, and next to nothing: no comparison worth a word.
        [4_250_000, "in 7 requests"],
        [4_260_000, "in 7 requests"],
    ])("compares the period with the one before it (%d in both)", async (both, words) => {
        gateway.fetch.mockImplementation(async ({ days }: { days: number }) => {
            const before = { ...rows[0], costMicrodollars: both - 4_250_000, date: "2026-10-20" };

            return { days, rows: days === 60 ? [...rows, before] : rows };
        });
        render(<Page />, { wrapper });

        expect(await screen.findByText(words)).toBeDefined();
        await waitFor(() => expect(gateway.fetch).toHaveBeenCalledWith({ days: 60 }));
    });

    it("compares 90 days with nothing: the gateway keeps no more", async () => {
        const user = userEvent.setup();

        render(<Page />, { wrapper });
        await user.click(await screen.findByRole("button", { name: "90 days" }));
        await waitFor(() => expect(gateway.fetch).toHaveBeenCalledWith({ days: 90 }));
        expect(gateway.fetch).not.toHaveBeenCalledWith({ days: 180 });
    });

    it("counts tokens, input and output together, on the Tokens tab", async () => {
        const user = userEvent.setup();

        render(<Page />, { wrapper });
        await screen.findByText("$4.25");
        await user.click(screen.getByRole("tab", { name: "Tokens" }));

        expect(await screen.findByText("1.6K")).toBeDefined();
        expect(screen.getByText("tokens in 7 requests")).toBeDefined();
        expect(screen.getByRole("table", { name: "Tokens per day by maker, 30 days" })).toBeDefined();
    });

    it("says there is nothing yet, instead of an empty chart", async () => {
        gateway.fetch.mockResolvedValue({ days: 30, rows: [] });
        render(<Page />, { wrapper });

        expect(await screen.findByText("Nothing yet")).toBeDefined();
        expect(screen.queryByRole("img")).toBeNull();
    });

    it("says so when the numbers cannot be read, and tries again on request", async () => {
        const user = userEvent.setup();

        // The page retries a failed read once, after a second.
        gateway.fetch.mockRejectedValue(new Error("down"));
        render(<Page />, { wrapper });

        const alert = await screen.findByRole("alert", undefined, { timeout: 4000 });

        expect(alert.textContent).toContain("Could not load your usage.");
        gateway.fetch.mockResolvedValue({ days: 30, rows });
        await user.click(screen.getByRole("button", { name: "Try again" }));
        expect(await screen.findByText("$4.25")).toBeDefined();
    });

    it("keeps budget alerts in Settings, with a link, and says what is not counted", async () => {
        render(<Page />, { wrapper });

        expect(screen.getByRole("link", { name: "Budget alerts" }).getAttribute("href")).toBe("/dashboard/settings/usage");
        expect(screen.getByText("Coding agents on your own plan are not in these figures.")).toBeDefined();
        expect(await screen.findByText("skills")).toBeDefined();
        expect(screen.getByText("projects")).toBeDefined();
    });
});

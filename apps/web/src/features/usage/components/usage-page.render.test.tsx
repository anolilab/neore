import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
const DEC_11_TEXT = /^Dec 11, 2026: \$0\.00$/;

const rows = [
    { completionTokens: 100, costMicrodollars: 3_000_000, date: "2026-12-09", modelId: "anthropic/claude-a", promptTokens: 900, requestCount: 4 },
    { completionTokens: 50, costMicrodollars: 1_000_000, date: "2026-12-10", modelId: "openai/gpt-a", promptTokens: 450, requestCount: 2 },
    { completionTokens: 10, costMicrodollars: 250_000, date: "2026-12-10", modelId: "other-maker/model", promptTokens: 90, requestCount: 1 },
];

const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

beforeEach(() => {
    gateway.fetch.mockReset();
    gateway.fetch.mockImplementation(async ({ days }: { days: number }) => {
        return { days, rows };
    });
});

describe("UsagePage", () => {
    it("shows the total, the makers with their share, the models and a table with the same numbers", async () => {
        render(<UsagePage />, { wrapper });

        expect(screen.getByRole("status")).toBeDefined();
        expect(await screen.findByText("$4.25")).toBeDefined();
        expect(screen.getByText("in 7 requests")).toBeDefined();

        // The makers, largest first, each with amount and share.
        const makers = within(screen.getAllByRole("list")[0] as HTMLElement).getAllByRole("listitem");

        expect(makers.map((item) => item.textContent)).toEqual([
            expect.stringContaining("Anthropic$3.004 requests71%"),
            expect.stringContaining("OpenAI$1.002 requests24%"),
            expect.stringContaining("Other$0.251 request6%"),
        ]);

        // One slider over the chart, and a table that carries what it draws.
        const table = screen.getByRole("table");

        expect(within(table).getByRole("row", { name: DEC_10_ROW })).toBeDefined();
        expect(within(table).getAllByRole("row")).toHaveLength(1 + 30);
        expect(screen.getByRole("meter", { name: "Claude A: share of the total" }).getAttribute("aria-valuenow")).toBe("71");
        // A model the catalogue does not know shows under its id.
        expect(screen.getByText("other-maker/model")).toBeDefined();
    });

    it("moves through the days with the arrow keys and shows the same numbers in the tooltip", async () => {
        const user = userEvent.setup();

        render(<UsagePage />, { wrapper });
        await screen.findByText("$4.25");

        const slider = screen.getByRole("slider", { name: "Day" });

        slider.focus();

        // Focus starts on the last day; the left arrow steps back one day, Home goes to the first, End to the last.
        expect(slider.getAttribute("aria-valuetext")).toMatch(DEC_11_TEXT);
        await user.keyboard("{ArrowLeft}");
        expect(slider.getAttribute("aria-valuetext")).toBe("Dec 10, 2026: $1.25 (Anthropic $0.00, OpenAI $1.00, Other $0.25)");
        // The tooltip says what the label says: the day's total, and each maker's amount and share of it.
        expect(screen.getByText("$1.00 · 80%")).toBeDefined();
        expect(screen.getByText("$0.25 · 20%")).toBeDefined();
        await user.keyboard("{ArrowLeft}");
        expect(slider.getAttribute("aria-valuenow")).toBe("27");
        await user.keyboard("{Home}");
        expect(slider.getAttribute("aria-valuenow")).toBe("0");
        await user.keyboard("{ArrowLeft}");
        expect(slider.getAttribute("aria-valuenow")).toBe("0");
        await user.keyboard("{End}");
        expect(slider.getAttribute("aria-valuenow")).toBe("29");
        await user.keyboard("a");
        expect(slider.getAttribute("aria-valuenow")).toBe("29");
    });

    it("keeps the day a finger tapped, although the finger leaves and the chart takes the focus after it", async () => {
        render(<UsagePage />, { wrapper });

        const slider = await screen.findByRole("slider", { name: "Day" });
        const pointer = (type: "pointerDown" | "pointerLeave" | "pointerMove", pointerType: string, clientX = 0): void => {
            const event = createEvent[type](slider);

            Object.defineProperties(event, { clientX: { value: clientX }, pointerType: { value: pointerType } });
            fireEvent(slider, event);
        };

        vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 270));

        pointer("pointerDown", "touch", 45);
        pointer("pointerLeave", "touch");
        fireEvent.focus(slider);
        expect(slider.getAttribute("aria-valuenow")).toBe("4");

        pointer("pointerDown", "touch", 105);
        expect(slider.getAttribute("aria-valuenow")).toBe("10");
    });

    it("reads the chosen period from the gateway again", async () => {
        const user = userEvent.setup();

        render(<UsagePage />, { wrapper });
        await screen.findByText("$4.25");
        expect(gateway.fetch).toHaveBeenLastCalledWith({ days: 30 });

        await user.click(screen.getByRole("button", { name: "7 days" }));
        await waitFor(() => expect(gateway.fetch).toHaveBeenLastCalledWith({ days: 7 }));
        expect(await screen.findByText("$4.25")).toBeDefined();
        expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(1 + 7);
    });

    it("counts tokens, input and output together, on the Tokens tab", async () => {
        const user = userEvent.setup();

        render(<UsagePage />, { wrapper });
        await screen.findByText("$4.25");
        await user.click(screen.getByRole("tab", { name: "Tokens" }));

        expect(await screen.findByText("1.6K")).toBeDefined();
        expect(screen.getByText("tokens in 7 requests")).toBeDefined();
        expect(screen.getByRole("table", { name: "Tokens per day by maker, 30 days" })).toBeDefined();
    });

    it("says there is nothing yet, instead of an empty chart", async () => {
        gateway.fetch.mockResolvedValue({ days: 30, rows: [] });
        render(<UsagePage />, { wrapper });

        expect(await screen.findByText("Nothing yet")).toBeDefined();
        expect(screen.queryByRole("slider")).toBeNull();
    });

    it("says so when the numbers cannot be read, and tries again on request", async () => {
        const user = userEvent.setup();

        // The page retries a failed read once, after a second.
        gateway.fetch.mockRejectedValueOnce(new Error("down")).mockRejectedValueOnce(new Error("down"));
        render(<UsagePage />, { wrapper });

        const alert = await screen.findByRole("alert", undefined, { timeout: 4000 });

        expect(alert.textContent).toContain("Could not load your usage.");
        await user.click(screen.getByRole("button", { name: "Try again" }));
        expect(await screen.findByText("$4.25")).toBeDefined();
    });

    it("keeps budget alerts in Settings, with a link, and says what is not counted", async () => {
        render(<UsagePage />, { wrapper });

        expect(screen.getByRole("link", { name: "Budget alerts" }).getAttribute("href")).toBe("/dashboard/settings/usage");
        expect(screen.getByText("Coding agents on your own plan are not in these figures.")).toBeDefined();
        expect(await screen.findByText("skills")).toBeDefined();
        expect(screen.getByText("projects")).toBeDefined();
    });
});

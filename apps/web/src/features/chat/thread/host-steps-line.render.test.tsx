/** The line above a coding agent's finished reply: how many steps and how long, closed; their kinds under it. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import HostStepsLine from "./host-steps-line";

vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)) };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: ({ message }: { message: string }) => message };
        },
    };
});

const FILES_READ = /files read/u;

const ran = { declined: 0, failed: 0, unfinished: 0 };

describe("the steps line", () => {
    it("is closed, says how many steps and how long, and opens to the kinds and the failures", async () => {
        const user = userEvent.setup();

        render(<HostStepsLine steps={{ ...ran, durationMs: 73_000, failed: 1, kinds: { edit: 2, execute: 3, read: 6 } }} />);

        const button = screen.getByRole("button", { name: "12 steps · 1 min 13 sec" });

        expect(button.getAttribute("aria-expanded")).toBe("false");
        // The shared row aligns left for a cloud reply; here it follows the reading direction.
        expect(button.className).toContain("text-start");
        expect(button.className).not.toContain("text-left");
        expect(screen.queryByText(FILES_READ)).toBeNull();

        await user.click(button);

        expect(button.getAttribute("aria-expanded")).toBe("true");
        expect(screen.getByText("6 files read, 3 commands run, 2 edits, 1 failed")).toBeDefined();
    });

    it("says of a call that did not complete only how it ended, never that it read, ran or deleted", async () => {
        const user = userEvent.setup();

        render(<HostStepsLine steps={{ declined: 2, failed: 0, kinds: {}, unfinished: 1 }} />);

        // No length is known here, so the line says the steps alone.
        await user.click(screen.getByRole("button", { name: "3 steps" }));

        expect(screen.getByText("2 declined, 1 not finished")).toBeDefined();
    });

    it.each([
        [8000, "1 step · 8 sec"],
        [200, "1 step · 1 sec"],
        [120_000, "1 step · 2 min"],
        [7_260_000, "1 step · 2 hr 1 min"],
    ])("words a turn of %i ms", (durationMs, name) => {
        render(<HostStepsLine steps={{ ...ran, durationMs, kinds: { think: 1 } }} />);

        expect(screen.getByRole("button", { name })).toBeDefined();
    });
});

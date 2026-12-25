// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { message?: string }) => descriptor.message, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { message: String.raw({ raw: strings }) };
        },
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)),
    };
});

const { default: MoveNoteLine } = await import("./move-note");

describe("the move note", () => {
    it("names the branch and says how many changes were carried over, and that the project folder stays as it is", () => {
        render(<MoveNoteLine note={{ branch: "neore/ab12cd34", copied: 7, outcome: "moved" }} />);

        expect(screen.getByRole("separator").getAttribute("aria-label")).toBe(
            "Moved to its own worktree on neore/ab12cd34. 7 changes were carried over. Your project folder stays as it is.",
        );
    });

    it("says it for one file and for none", () => {
        const { rerender } = render(<MoveNoteLine note={{ branch: "b", copied: 1, outcome: "moved" }} />);

        expect(screen.getByRole("separator").getAttribute("aria-label")).toContain("1 change was carried over. Your project folder stays as it is.");
        rerender(<MoveNoteLine note={{ branch: "b", copied: 0, outcome: "moved" }} />);
        expect(screen.getByRole("separator").getAttribute("aria-label")).toContain("No changes were carried over.");
    });

    it("names the branch a failed move left behind", () => {
        render(<MoveNoteLine note={{ branch: "neore/ab12cd34", outcome: "failed" }} />);

        expect(screen.getByRole("separator").getAttribute("aria-label")).toBe(
            "This chat could not move and stays in the project folder. The worktree it made is still there, on neore/ab12cd34.",
        );
        expect(screen.getByText("neore/ab12cd34").tagName).toBe("CODE");
    });

    it("says a failed move stays in the project folder", () => {
        render(<MoveNoteLine note={{ outcome: "failed" }} />);

        expect(screen.getByRole("separator").getAttribute("aria-label")).toBe("This chat could not move and stays in the project folder.");
    });
});

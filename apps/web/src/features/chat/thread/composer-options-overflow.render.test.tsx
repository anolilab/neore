// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import ComposerOptionsOverflow from "./composer-options-overflow";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const OPTIONS_BUTTON = /Composer options/;

describe("ComposerOptionsOverflow", () => {
    it("shows no button when none of its controls applies", () => {
        render(<ComposerOptionsOverflow items={[false, undefined, null]} onOpenChange={vi.fn()} open={false} />);

        expect(screen.queryByRole("button", { name: OPTIONS_BUTTON })).toBeNull();
    });
});

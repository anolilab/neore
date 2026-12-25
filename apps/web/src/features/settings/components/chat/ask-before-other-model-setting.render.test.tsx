// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
    return { settings: undefined as Record<string, boolean> | null | undefined };
});
const updateLatest = vi.hoisted(() => vi.fn<(build: () => unknown) => Promise<void>>(() => Promise.resolve()));

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUpdateUserSettings: () => {
            return { updateLatest };
        },
        useUserSettings: () => {
            return { data: state.settings };
        },
    };
});

const { default: AskBeforeOtherModelSetting } = await import("./ask-before-other-model-setting");

const control = () => screen.getByRole("switch", { name: "Ask before using another model" });

describe("AskBeforeOtherModelSetting", () => {
    beforeEach(() => {
        updateLatest.mockClear();
        state.settings = undefined;
    });

    it("is on for someone who never chose, and cannot be changed before the settings are known", () => {
        const { rerender } = render(<AskBeforeOtherModelSetting />);

        expect(control().matches(":disabled, [data-disabled]")).toBe(true);

        state.settings = null;
        rerender(<AskBeforeOtherModelSetting />);

        expect(control().getAttribute("aria-checked")).toBe("true");
        expect(control().matches(":disabled, [data-disabled]")).toBe(false);
    });

    it("saves the choice", () => {
        state.settings = {};
        render(<AskBeforeOtherModelSetting />);
        fireEvent.click(control());

        expect(updateLatest.mock.calls[0]?.[0]()).toStrictEqual({ askBeforeOtherModel: false });
    });
});

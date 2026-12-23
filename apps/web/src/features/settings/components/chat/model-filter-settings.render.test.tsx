// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ModelFilterRules } from "@/hooks/use-model-filter-rules";

import ModelFilterSettings from "./model-filter-settings";

const MODEL_ID_PLACEHOLDER = /model id/iu;

const state = vi.hoisted(() => {
    return { error: vi.fn(), loaded: true, saved: {} as { blockedModels?: string[] }, saveRules: vi.fn() };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { error: state.error, success: vi.fn() } };
});

vi.mock("@/hooks/use-model-filter-rules", () => {
    return {
        useBlockedCreators: () => {
            return { blockedCreators: [], isPending: false, setBlockedCreators: vi.fn() };
        },
        useUpdateModelFilterRules: () => {
            return { isLoaded: state.loaded, rules: state.saved, updateRules: state.saveRules };
        },
        withoutCreator: (current: string[]) => current,
    };
});

afterEach(() => {
    cleanup();
    state.error.mockClear();
    state.saveRules.mockReset();
    state.loaded = true;
});

/** The rules an edit leaves, applied to what was saved. */
const savedAfter = (): ModelFilterRules => (state.saveRules.mock.calls.at(-1)?.[0] as (current: ModelFilterRules) => ModelFilterRules)(state.saved);

describe("blocked models on the filter settings screen", () => {
    it("shows a block saved under a removed model's id as the model that runs it, once", () => {
        state.saved = { blockedModels: ["cf-kimi-k2.5", "cf-nemotron-3-120b", "cf-gpt-oss-120b"] };

        render(<ModelFilterSettings />);

        expect(screen.getAllByText("cf-qwen3.8-27b")).toHaveLength(1);
        expect(screen.queryByText("cf-kimi-k2.5")).toBeNull();
        expect(screen.getByText("cf-gpt-oss-120b")).toBeTruthy();
    });

    it("removes every saved spelling of the model when its block is removed, and keeps unrelated blocks", () => {
        state.saved = { blockedModels: ["cf-kimi-k2.5", "cf-nemotron-3-120b", "cf-gpt-oss-120b"] };

        render(<ModelFilterSettings />);
        fireEvent.click(screen.getByRole("button", { name: "Remove cf-qwen3.8-27b from blocked list" }));

        expect(savedAfter().blockedModels).toStrictEqual(["cf-gpt-oss-120b"]);
    });

    it("does not add a second block for the model a saved block already names", () => {
        state.saved = { blockedModels: ["cf-kimi-k2.5"] };

        render(<ModelFilterSettings />);
        fireEvent.change(screen.getByPlaceholderText(MODEL_ID_PLACEHOLDER), { target: { value: "cf-qwen3.8-27b" } });
        fireEvent.click(screen.getByRole("button", { name: "Block" }));

        expect(state.error).toHaveBeenCalledWith("Model already blocked");
        expect(state.saveRules).not.toHaveBeenCalled();
    });

    it("keeps the switches off until an edit can be saved", () => {
        state.saved = {};
        state.loaded = false;

        render(<ModelFilterSettings />);
        fireEvent.click(screen.getByRole("switch", { name: "Zero Data Retention (ZDR)" }));

        expect(screen.getByRole("switch", { name: "Zero Data Retention (ZDR)" }).getAttribute("aria-disabled")).toBe("true");
        expect(state.saveRules).not.toHaveBeenCalled();
    });
});

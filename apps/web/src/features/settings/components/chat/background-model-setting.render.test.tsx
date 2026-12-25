// @vitest-environment jsdom

/** Who writes titles, commit and pull request text: which models are offered, what is saved, and a choice that stays visible. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import BackgroundModelSetting from "./background-model-setting";

const state = vi.hoisted(() => {
    return { chosen: undefined as string | undefined, flag: true, save: vi.fn(async () => {}) };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { _: () => "" }, t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray) => strings.join("") };
});
vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [] };
});
vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagEnabled: () => state.flag };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    custom_providers: {
                        listCustomProviders: {
                            queryOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    const models = [{ id: "small" }];

    return {
        useQuery: () => {
            return {
                data: [
                    { baseUrl: "http://localhost:11434/v1", enabled: true, id: "home", models, name: "Home", type: "local-browser" },
                    { baseUrl: "https://example.com/v1", enabled: true, id: "cloud", models: [{ id: "big" }], name: "Cloud", type: "openai" },
                ],
            };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUpdateUserSettings: () => {
            return { updateExact: state.save };
        },
        useUserSettings: () => {
            return { data: { backgroundModel: state.chosen } };
        },
    };
});

const GONE = /no longer one of your local models/u;
const LABEL = { name: "Titles, commit and pull request text" };

beforeEach(() => {
    state.save.mockClear();
    state.chosen = undefined;
    state.flag = true;
});

describe(BackgroundModelSetting, () => {
    it("offers the person's local models only, and saves the one picked", async () => {
        const user = userEvent.setup();

        render(<BackgroundModelSetting />);
        await user.click(screen.getByRole("combobox", LABEL));

        expect(screen.queryByRole("option", { name: "big" })).toBeNull();

        await user.click(await screen.findByRole("option", { name: "small" }));
        expect(state.save).toHaveBeenCalledWith({ backgroundModel: "custom:home/small" });
    });

    it("is hidden without its flag, but not a choice that is in effect", async () => {
        const user = userEvent.setup();

        state.flag = false;

        const { rerender } = render(<BackgroundModelSetting key="none" />);

        expect(screen.queryByRole("combobox", LABEL)).toBeNull();

        state.chosen = "custom:home/small";
        rerender(<BackgroundModelSetting key="chosen" />);
        await user.click(screen.getByRole("combobox", LABEL));
        await user.click(await screen.findByRole("option", { name: "Neore" }));
        expect(state.save).toHaveBeenCalledWith({ backgroundModel: "" });
    });

    it("says that a chosen model is gone, and still names it", () => {
        state.chosen = "custom:home/deleted";
        render(<BackgroundModelSetting />);

        expect(screen.getByText(GONE)).toBeTruthy();
        expect(screen.getByRole("combobox", LABEL).textContent).toContain("deleted");
    });
});

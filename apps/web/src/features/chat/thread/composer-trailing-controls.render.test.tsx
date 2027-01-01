// @vitest-environment jsdom

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ComposerTrailingControls from "./composer-trailing-controls";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

const state = vi.hoisted(() => {
    return {
        contextWindow: 1000,
        defaultLanguage: "en-US",
        isLocal: false,
        language: "en-US",
        pinned: false,
        usedTokens: 0,
    };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { threadId: "t1" };
        },
    };
});
vi.mock("@/features/chat/core/hooks/use-model-info", () => {
    return {
        default: () => {
            return { contextWindow: state.contextWindow };
        },
    };
});
vi.mock("@/features/chat/core/hooks/use-thread-usage", () => {
    return {
        default: () => {
            return { totalTokens: state.usedTokens };
        },
    };
});
vi.mock("@/features/chat/core/utils/language-utilities", () => {
    return {
        createLanguageList: () => [
            { label: "Deutsch", value: "de-DE" },
            { label: "English (US)", value: "en-US" },
        ],
    };
});
vi.mock("@/features/chat/goal/composer-goal", () => {
    return {
        useGoalModelTarget: () => {
            return { isLocal: state.isLocal };
        },
    };
});
vi.mock("@/features/chat/goal/use-pinned-goal-shown", () => {
    return { default: () => state.pinned };
});
vi.mock("./use-response-language", () => {
    return {
        default: () => {
            return { defaultLanguage: state.defaultLanguage, language: state.language };
        },
    };
});
// The controls have tests of their own: here they only show where they sit.
vi.mock("@/features/chat/goal/pinned-goal", () => {
    return {
        default: () => <button type="button">Pin goal</button>,
    };
});
vi.mock("@/features/chat/aside/composer-ask-aside", () => {
    return {
        default: ({ onOpened }: { onOpened?: () => void }) => (
            <button onClick={onOpened} type="button">
                Ask a side question
            </button>
        ),
    };
});
vi.mock("./composer-context-count", () => {
    return {
        default: () => <button type="button">Context meter</button>,
    };
});
vi.mock("./composer-language-selector", () => {
    return {
        default: () => <button type="button">Response language</button>,
    };
});

const OPTIONS_NAME = "More options";

const renderControls = (props: Partial<ComponentProps<typeof ComposerTrailingControls>> = {}) => {
    render(<ComposerTrailingControls disabled={false} isAnonymous={false} minimal={false} textMode threadId="t1" {...props} />);
};

/**
 * The closed menu stays mounted (the pinned goal's control keeps the goal chip's data), outside the row and hidden: a query on
 * `screen` finds the row, one inside this finds the menu.
 */
const menu = () => within(screen.getByRole("dialog", { hidden: true, name: OPTIONS_NAME }));

describe("ComposerTrailingControls", () => {
    beforeEach(() => {
        Object.assign(state, { contextWindow: 1000, defaultLanguage: "en-US", isLocal: false, language: "en-US", pinned: false, usedTokens: 0 });
    });

    it("puts every control in the menu, with the rows it is given", () => {
        renderControls({
            extra: [
                <button key="extra" type="button">
                    Quality
                </button>,
                false,
            ],
        });

        for (const name of ["Quality", "Pin goal", "Ask a side question", "Context meter", "Response language"]) {
            expect(screen.queryByRole("button", { name })).toBeNull();
            expect(menu().getByRole("button", { hidden: true, name })).toBeTruthy();
        }
    });

    it.each([
        ["filling up", 700],
        ["nearly full", 950],
        ["full", 1100],
    ])("shows the meter beside the button once the context is %s, and leaves the button's name alone", (_label, usedTokens) => {
        state.usedTokens = usedTokens;

        renderControls();

        // In the row, and still in the menu.
        expect(screen.getByRole("button", { name: "Context meter" })).toBeTruthy();
        expect(menu().getByRole("button", { hidden: true, name: "Context meter" })).toBeTruthy();
        expect(screen.getByRole("button", { name: OPTIONS_NAME })).toBeTruthy();
    });

    it("keeps the meter in the menu alone while the context has room", () => {
        state.usedTokens = 699;

        renderControls();

        expect(screen.queryByRole("button", { name: "Context meter" })).toBeNull();
        expect(menu().getByRole("button", { hidden: true, name: "Context meter" })).toBeTruthy();
    });

    it("says on the button that settings it holds are changed, and shows no meter in a media mode", () => {
        state.usedTokens = 950;

        renderControls({ note: "some settings are changed", textMode: false });

        expect(screen.getByRole("button", { name: "More options, some settings are changed" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Context meter" })).toBeNull();
    });

    it.each([
        ["an anonymous visitor", { isAnonymous: true }, ["Ask a side question", "Context meter", "Response language"]],
        ["a minimal composer", { minimal: true }, ["Pin goal", "Context meter", "Response language"]],
        ["a media mode", { textMode: false }, ["Response language"]],
        ["a chat not created yet", { threadId: undefined }, ["Context meter", "Response language"]],
    ])("leaves out what does not apply to %s", (_label, props, expected) => {
        renderControls(props);

        expect(
            menu()
                .getAllByRole("button", { hidden: true })
                .map((button) => button.textContent),
        ).toEqual(expected);
    });

    it("leaves the pin out for a model that runs in the browser", () => {
        state.isLocal = true;
        state.pinned = true;

        renderControls();

        expect(menu().queryByRole("button", { hidden: true, name: "Pin goal" })).toBeNull();
        expect(screen.getByRole("button", { name: OPTIONS_NAME })).toBeTruthy();
    });

    it("closes the menu once a side question opens its panel", async () => {
        renderControls();

        await userEvent.click(screen.getByRole("button", { name: OPTIONS_NAME }));
        expect(screen.getByRole("button", { name: OPTIONS_NAME }).getAttribute("aria-expanded")).toBe("true");

        await userEvent.click(screen.getByRole("button", { name: "Ask a side question" }));

        expect(screen.getByRole("button", { name: OPTIONS_NAME }).getAttribute("aria-expanded")).toBe("false");
    });

    it("says in the button's name that a goal is pinned and that the chat answers in another language", () => {
        state.pinned = true;
        state.language = "de-DE";

        renderControls();

        expect(screen.getByRole("button", { name: "More options, a goal is pinned, response language: Deutsch" })).toBeTruthy();
    });
});

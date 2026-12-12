// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ReturnedPrompt } from "./returned-prompts";
import { ReturnedPromptList } from "./returned-prompts-list";

// The native primitives as DOM elements. A scrolling view records that it is one, and `Text` records its line limit and scaling.
// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    Modal: ({ children, visible }: { children: ReactNode; visible: boolean }) => {
        if (!visible) {
            return null;
        }

        return <div data-testid="modal">{children}</div>;
    },
    Pressable: ({ children, disabled, onPress }: { children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
    ),
    ScrollView: ({ accessibilityLabel, children }: { accessibilityLabel?: string; children: ReactNode }) => (
            <div aria-label={accessibilityLabel} data-scrolls="true">
                {children}
            </div>
    ),
    Text: ({ allowFontScaling, children, numberOfLines }: { allowFontScaling?: boolean; children: ReactNode; numberOfLines?: number }) => (
            <span data-lines={numberOfLines} data-scaling={String(allowFontScaling ?? true)}>
                {children}
            </span>
    ),
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

const LONG = Array.from({ length: 400 }, (_, index) => `Line ${String(index)} of a long message.`).join("\n");

describe(ReturnedPromptList, () => {
    const mounted: { container?: HTMLElement; root?: Root } = {};
    const onDiscard = vi.fn();
    const onResend = vi.fn();
    const item: ReturnedPrompt = { clientMessageId: "a", id: "returned-1", prompt: LONG, reason: "Could not send." };

    const buttonNamed = (name: string): HTMLButtonElement | undefined => [...mounted.container?.querySelectorAll("button") ?? []].find((button) => button.textContent === name);

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        onDiscard.mockClear();
        onResend.mockClear();
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
        act(() => {
            mounted.root?.render(createElement(ReturnedPromptList, { isResendBlocked: false, items: [item], onDiscard, onResend, resending: new Set<string>() }));
        });
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
    });

    it("shows three lines of a long prompt, and the whole of it only in the read-only view", () => {
        expect(mounted.container?.querySelector("[data-lines='3']")?.textContent).toBe(LONG);
        expect(mounted.container?.querySelector("[data-testid='modal']")).toBeNull();

        act(() => {
            buttonNamed("View full message")?.click();
        });

        const view = mounted.container?.querySelector("[data-testid='modal']");

        expect(view?.querySelector("[aria-label='Full message'][data-scrolls]")?.textContent).toBe(LONG);
    });

    it("keeps the text on the system's size in both places, so a larger setting grows what is read", () => {
        act(() => {
            buttonNamed("View full message")?.click();
        });

        const scaling = [...mounted.container?.querySelectorAll<HTMLElement>("[data-scaling]") ?? []].map((node) => node.dataset.scaling);

        expect(scaling.length).toBeGreaterThan(1);
        expect(new Set(scaling)).toStrictEqual(new Set(["true"]));
    });

    it("opens and closes without sending, discarding or changing the item", () => {
        act(() => {
            buttonNamed("View full message")?.click();
        });
        act(() => {
            buttonNamed("Close")?.click();
        });

        expect(mounted.container?.querySelector("[data-testid='modal']")).toBeNull();
        expect(onResend).not.toHaveBeenCalled();
        expect(onDiscard).not.toHaveBeenCalled();
        expect(item.prompt).toBe(LONG);
    });
});

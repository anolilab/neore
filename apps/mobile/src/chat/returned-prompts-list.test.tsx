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
    Pressable: ({ accessibilityLabel, children, disabled, onPress }: { accessibilityLabel?: string; children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
    ),
    ScrollView: ({ accessibilityLabel, children }: { accessibilityLabel?: string; children: ReactNode }) => (
            <div aria-label={accessibilityLabel} data-scrolls="true">
                {children}
            </div>
    ),
    Text: ({ children, numberOfLines }: { children: ReactNode; numberOfLines?: number }) => (
            <span data-lines={numberOfLines}>
                {children}
            </span>
    ),
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

// eslint-disable-next-line no-restricted-syntax -- native module; the viewer's top inset is read from it
vi.mock(import("react-native-safe-area-context"), () => {
    const insets = { bottom: 0, left: 0, right: 0, top: 47 };

    return { useSafeAreaInsets: () => insets } as never;
});

const LONG = Array.from({ length: 400 }, (_, index) => `Line ${String(index)} of a long message.`).join("\n");

describe(ReturnedPromptList, () => {
    const mounted: { container?: HTMLElement; root?: Root } = {};
    const onDiscard = vi.fn();
    const onResend = vi.fn();
    const onUseText = vi.fn();
    const item: ReturnedPrompt = { clientMessageId: "a", id: "returned-1", prompt: LONG, reason: "Could not send." };

    const buttonNamed = (name: string): HTMLButtonElement | undefined => [...mounted.container?.querySelectorAll("button") ?? []].find((button) => button.textContent === name);

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        onDiscard.mockClear();
        onResend.mockClear();
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
        act(() => {
            mounted.root?.render(createElement(ReturnedPromptList, { isResendBlocked: false, items: [item], onDiscard, onResend, onUseText, resending: new Set<string>() }));
        });
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
    });

    it("offers the text alone of a message with files, whose uploads the server may have deleted by now", () => {
        const withFiles: ReturnedPrompt = { ...item, files: [{ id: "f1", name: "plan.pdf" }], id: "returned-2", prompt: "Read this" };

        expect(buttonNamed("Use text only")).toBeUndefined();

        act(() => {
            mounted.root?.render(
                createElement(ReturnedPromptList, { isResendBlocked: false, items: [withFiles], onDiscard, onResend, onUseText, resending: new Set<string>() }),
            );
        });
        act(() => {
            buttonNamed("Use text only")?.click();
        });

        expect(onUseText).toHaveBeenCalledExactlyOnceWith(withFiles);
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

    it("names each action by its message, so several can be told apart by ear", () => {
        const labels = [...mounted.container?.querySelectorAll("button") ?? []].map((button) => button.getAttribute("aria-label"));

        expect(labels.filter((label) => label?.startsWith("Resend, message 1 of 1: Line 0"))).toHaveLength(1);
        expect(labels.filter((label) => label?.startsWith("Discard, message 1 of 1: Line 0"))).toHaveLength(1);
    });

    it("tells two prompts that start alike apart, by their place in the list", () => {
        const same = "The same forty characters begin both of these";
        const items: ReturnedPrompt[] = [
            { clientMessageId: "a", id: "returned-a", prompt: `${same} first`, reason: "x" },
            { clientMessageId: "b", id: "returned-b", prompt: `${same} second`, reason: "x" },
        ];

        act(() => {
            mounted.root?.render(createElement(ReturnedPromptList, { isResendBlocked: false, items, onDiscard, onResend, onUseText, resending: new Set<string>() }));
        });

        const labels = [...mounted.container?.querySelectorAll("button") ?? []].map((button) => button.getAttribute("aria-label")).filter((label) => label !== null);

        expect(new Set(labels).size).toBe(labels.length);
        expect(labels.some((label) => label.includes("message 2 of 2"))).toBe(true);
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

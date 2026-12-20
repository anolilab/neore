// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ThreadSelectionBar } from "./thread-selection-bar";

const { announceForAccessibility } = vi.hoisted(() => {
    return { announceForAccessibility: vi.fn() };
});

// The native primitives as plain DOM elements; react-native's own cannot load in Node.
// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the component imports the primitives itself
vi.mock(
    import("react-native"),
    () =>
        ({
            AccessibilityInfo: { announceForAccessibility },
            Platform: { OS: "ios" },
            Pressable: ({
                accessibilityState,
                children,
                disabled,
                onPress,
            }: {
                accessibilityState?: { expanded?: boolean };
                children: ReactNode;
                disabled?: boolean;
                onPress?: () => void;
            }) => (
                <button aria-expanded={accessibilityState?.expanded} disabled={disabled} onClick={onPress} type="button">
                    {children}
                </button>
            ),
            Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
            View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        }) as never,
);

const mounted: Root[] = [];

beforeEach(() => {
    // React reads this to allow `act` outside a testing library.
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
    act(() => {
        for (const root of mounted) {
            root.unmount();
        }
    });
    mounted.length = 0;
    document.body.replaceChildren();
});

const mount = (props: Partial<Parameters<typeof ThreadSelectionBar>[0]> = {}) => {
    const handlers = { onAction: vi.fn(), onCancel: vi.fn(), onSelectAll: vi.fn() };
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.append(container);
    mounted.push(root);
    act(() => {
        root.render(<ThreadSelectionBar count={2} disabled={false} reason={undefined} {...handlers} {...props} />);
    });

    return { ...handlers, container };
};

const press = (container: HTMLElement, label: string) => {
    const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);

    act(() => {
        button?.click();
    });
};

describe(ThreadSelectionBar, () => {
    it("says how many chats are picked", () => {
        expect(mount({ count: 1 }).container.textContent).toContain("1 chat selected");
        expect(mount({ count: 3 }).container.textContent).toContain("3 chats selected");
    });

    it("tells VoiceOver each new count once, and not again on an unrelated render", () => {
        announceForAccessibility.mockClear();

        const { container } = mount({ count: 1 });
        const root = mounted.at(-1);

        act(() => {
            root?.render(<ThreadSelectionBar count={1} disabled onAction={vi.fn()} onCancel={vi.fn()} onSelectAll={vi.fn()} reason="Offline" />);
        });
        act(() => {
            root?.render(<ThreadSelectionBar count={4} disabled onAction={vi.fn()} onCancel={vi.fn()} onSelectAll={vi.fn()} reason="Offline" />);
        });

        expect(announceForAccessibility.mock.calls).toStrictEqual([["1 chat selected"], ["4 chats selected"]]);
        expect(container.textContent).toContain("4 chats selected");
    });

    it("offers \"Add to collection\" only when the screen gives it, and opens the picker with it", () => {
        expect(mount().container.textContent).not.toContain("Add to collection");

        const onAddToCollection = vi.fn();
        const { container } = mount({ addToCollectionLabel: "Add to collection", onAddToCollection });

        press(container, "Add to collection");

        expect(onAddToCollection).toHaveBeenCalledTimes(1);
    });

    it("asks for the action that was pressed", () => {
        const { container, onAction } = mount();

        press(container, "Pin");
        press(container, "Archive");
        press(container, "Delete");

        expect(onAction.mock.calls.map(([action]) => action)).toStrictEqual([{ kind: "pin" }, { kind: "archive" }, { kind: "delete" }]);
    });

    it("offers the snooze choices only once Snooze is pressed, and asks for the chosen one", () => {
        const { container, onAction } = mount();

        expect(container.textContent).not.toContain("Tomorrow");

        press(container, "Snooze");

        expect(container.textContent).toContain("Tomorrow");

        press(container, "Tomorrow");

        expect(onAction).toHaveBeenCalledWith({ choice: "tomorrow", kind: "snooze" });
        expect(container.textContent).not.toContain("Next week");
    });

    it("tells assistive technology whether the snooze choices are shown", () => {
        const { container } = mount();
        const snooze = () => [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === "Snooze");

        expect(snooze()?.getAttribute("aria-expanded")).toBe("false");

        press(container, "Snooze");

        expect(snooze()?.getAttribute("aria-expanded")).toBe("true");

        press(container, "Snooze");

        expect(snooze()?.getAttribute("aria-expanded")).toBe("false");
    });

    it("turns the actions off with the reason while offline, and still lets the person leave selection", () => {
        const { container, onAction, onCancel } = mount({ disabled: true, reason: "Unavailable offline. Reconnect to send." });

        expect(container.textContent).toContain("Unavailable offline. Reconnect to send.");

        press(container, "Pin");
        press(container, "Delete");
        press(container, "Cancel");

        expect(onAction).not.toHaveBeenCalled();
        expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it("selects every chat when asked", () => {
        const { container, onSelectAll } = mount();

        press(container, "Select all");

        expect(onSelectAll).toHaveBeenCalledTimes(1);
    });
});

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
    counts.mockReset().mockResolvedValue([]);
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

/** The answer to how many open pull requests the picked chats have. */
const counts = vi.fn<(...args: unknown[]) => Promise<{ count: number; open: number; threadId: string }[]>>();
const client = () => {
    return { query: counts } as never;
};
const picked = (count: number) => new Set(Array.from({ length: count }, (_, index) => `t${String(index)}`));

const mount = (props: Partial<Parameters<typeof ThreadSelectionBar>[0]> = {}) => {
    const handlers = { onAction: vi.fn(), onCancel: vi.fn(), onSelectAll: vi.fn() };
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.append(container);
    mounted.push(root);
    act(() => {
        root.render(<ThreadSelectionBar client={client} disabled={false} reason={undefined} threadIds={picked(2)} {...handlers} {...props} />);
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
        expect(mount({ threadIds: picked(1) }).container.textContent).toContain("1 chat selected");
        expect(mount({ threadIds: picked(3) }).container.textContent).toContain("3 chats selected");
    });

    it("tells VoiceOver each new count once, and not again on an unrelated render", () => {
        announceForAccessibility.mockClear();

        const { container } = mount({ threadIds: picked(1) });
        const root = mounted.at(-1);

        act(() => {
            root?.render(<ThreadSelectionBar client={client} disabled onAction={vi.fn()} onCancel={vi.fn()} onSelectAll={vi.fn()} reason="Offline" threadIds={picked(1)} />);
        });
        act(() => {
            root?.render(<ThreadSelectionBar client={client} disabled onAction={vi.fn()} onCancel={vi.fn()} onSelectAll={vi.fn()} reason="Offline" threadIds={picked(4)} />);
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

    it("offers to wait for a pull request once one of the picked chats is known to have an open one", async () => {
        counts.mockResolvedValue([{ count: 2, open: 0, threadId: "t0" }, { count: 1, open: 1, threadId: "t1" }]);

        const { container, onAction } = mount();

        await act(async () => {
            press(container, "Snooze");
            await Promise.resolve();
        });

        expect(counts).toHaveBeenCalledExactlyOnceWith(expect.anything(), { threadIds: ["t0", "t1"] });

        press(container, "Until their pull requests change");

        expect(onAction).toHaveBeenCalledWith({ choice: "pullRequestChange", kind: "snooze" });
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

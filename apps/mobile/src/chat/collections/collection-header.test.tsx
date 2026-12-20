// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CollectionHeader } from "./collection-header";
import { collectionText } from "./text";

// The native primitives as plain DOM elements; react-native's own cannot load in Node.
// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the component imports the primitives itself
vi.mock(
    import("react-native"),
    () =>
        ({
            Pressable: ({
                accessibilityHint,
                accessibilityLabel,
                children,
                onLongPress,
                onPress,
            }: {
                accessibilityHint?: string;
                accessibilityLabel?: string;
                children: ReactNode;
                onLongPress?: () => void;
                onPress?: () => void;
            }) => (
                <button aria-label={accessibilityLabel} data-hint={accessibilityHint} data-long={onLongPress ? "yes" : "no"} onClick={onPress} onContextMenu={onLongPress} type="button">
                    {children}
                </button>
            ),
            Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
            View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        }) as never,
);

const mounted: Root[] = [];

beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
    act(() => {
        for (const root of mounted) {
            root.unmount();
        }
    });
    mounted.length = 0;
});

const mount = (props: Partial<Parameters<typeof CollectionHeader>[0]> = {}) => {
    const onToggle = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    mounted.push(root);
    act(() => {
        root.render(
            <CollectionHeader
                collection={{ color: "blue", id: "c1", name: "Release", syncedAt: 1, updatedAt: 1 }}
                isCollapsed
                onOpenMenu={vi.fn()}
                onToggle={onToggle}
                summary={{ archivedCount: 0, shownCount: 3, status: "needsYou", waiting: 1 }}
                text={collectionText("en")}
                {...props}
            />,
        );
    });

    return { container, onToggle };
};

describe(CollectionHeader, () => {
    it("shows a collapsed collection's name and its most urgent state with how many wait", () => {
        const { container } = mount();

        expect(container.textContent).toContain("Release");
        expect(container.textContent).toContain("3 · needs you (1)");
        expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Release, 3 · needs you (1)");
    });

    it("folds on a press", () => {
        const { container, onToggle } = mount();

        act(() => {
            container.querySelector("button")?.click();
        });

        expect(onToggle).toHaveBeenCalledTimes(1);
    });

    it("has no menu, and no hint about one, when the person cannot write", () => {
        const { container } = mount({ onOpenMenu: undefined });
        const button = container.querySelector("button");

        expect(button?.dataset.long).toBe("no");
        expect(button?.dataset.hint).toBeUndefined();
    });

    it("claims no state for a saved copy", () => {
        const { container } = mount({ summary: { archivedCount: 0, shownCount: 3 } });

        expect(container.textContent).not.toContain("needs you");
    });
});

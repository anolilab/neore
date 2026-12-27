// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AddedToTurnNotice } from "./added-to-turn-notice";
import { hostRunText } from "./text";

// eslint-disable-next-line no-restricted-syntax -- react-native's primitives cannot load in Node; there is nothing to inject
vi.mock(import("react-native"), () => ({
    Pressable: ({ children, onPress }: { children: ReactNode; onPress?: () => void }) => (
        <button onClick={onPress} type="button">
            {children}
        </button>
    ),
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}) as never);

// eslint-disable-next-line no-restricted-syntax -- a native module
vi.mock(import("expo-crypto"), () => ({ randomUUID: () => crypto.randomUUID() }) as never);

// eslint-disable-next-line no-restricted-syntax -- the colours module loads native styling that Node cannot
vi.mock(import("@/lib/colors"), () => ({ COLORS: { ink: "#000", quiet: "#666" } }) as never);

const text = hostRunText("en");

describe("what is said above the box about words added to the turn", () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const props = { onDismissNotice: vi.fn(), onDismissReturned: vi.fn(), onPutBack: vi.fn() };
    const buttons = () => [...mounted.container.querySelectorAll("button")].map((entry) => entry.textContent);
    const click = (label: string) => {
        act(() => {
            [...mounted.container.querySelectorAll("button")].find((entry) => entry.textContent === label)?.click();
        });
    };

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        vi.clearAllMocks();
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
    });

    it("draws nothing when there is nothing to say", () => {
        act(() => {
            mounted.root.render(<AddedToTurnNotice {...props} notice={undefined} returned={undefined} text={text} />);
        });

        expect(mounted.container.childElementCount).toBe(0);
    });

    it("says what became of an add, and lets the person dismiss it", () => {
        act(() => {
            mounted.root.render(<AddedToTurnNotice {...props} notice={{ kind: "verdict", verdict: "applied" }} returned={undefined} text={text} />);
        });

        expect(mounted.container.textContent).toContain(text.addedToTurn);

        click(text.dismiss);

        expect(props.onDismissNotice).toHaveBeenCalledOnce();
    });

    it("offers words that came back with why, to put back or let go", () => {
        act(() => {
            mounted.root.render(<AddedToTurnNotice {...props} notice={undefined} returned={{ reason: text.notTaken, words: "go left" }} text={text} />);
        });

        expect(mounted.container.textContent).toContain(text.notTaken);
        expect(mounted.container.textContent).toContain("go left");
        expect(buttons()).toEqual([text.putBack, text.dismiss]);

        click(text.putBack);
        click(text.dismiss);

        expect(props.onPutBack).toHaveBeenCalledOnce();
        expect(props.onDismissReturned).toHaveBeenCalledOnce();
        expect(props.onDismissNotice).not.toHaveBeenCalled();
    });
});

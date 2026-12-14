// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UnsavedChatRow } from "./unsaved-chat-row";

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    Pressable: ({ accessibilityHint, children }: { accessibilityHint?: string; children: ReactNode }) => <div data-hint={accessibilityHint}>{children}</div>,
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
} as never));

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator; the link's target is read here
vi.mock(import("expo-router"), () => ({
    Link: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>,
} as never));

describe(UnsavedChatRow, () => {
    const mounted: { container?: HTMLElement; root?: Root } = {};

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
    });

    it("shows the first message and how many did not go, and links to the chat under its own key", () => {
        act(() => {
            mounted.root?.render(createElement(UnsavedChatRow, { chat: { count: 2, key: "new:3", mayHaveBeenSent: false, preview: "Left behind" } }));
        });

        expect(mounted.container?.textContent).toContain("Left behind");
        expect(mounted.container?.textContent).toContain("2 messages not sent");
        expect(mounted.container?.querySelector("a")?.getAttribute("href")).toBe("/chat/new?unsaved=new%3A3");
    });

    it("does not call a message that may have reached the server not sent", () => {
        act(() => {
            mounted.root?.render(createElement(UnsavedChatRow, { chat: { count: 1, key: "new:2", mayHaveBeenSent: true, preview: "Maybe" } }));
        });

        expect(mounted.container?.textContent).toContain("1 message may have been sent");
        expect(mounted.container?.textContent).not.toContain("not sent");
        // The hint under it agrees: it does not call the messages unsent.
        expect(mounted.container?.querySelector<HTMLElement>("[data-hint]")?.dataset.hint).not.toContain("not sent");
    });

    it("says one message in the singular", () => {
        act(() => {
            mounted.root?.render(createElement(UnsavedChatRow, { chat: { count: 1, key: "new:1", mayHaveBeenSent: false, preview: "One" } }));
        });

        expect(mounted.container?.textContent).toContain("1 message not sent");
    });
});

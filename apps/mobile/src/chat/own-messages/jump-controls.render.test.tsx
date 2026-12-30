// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, createElement, Fragment } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ShownRow } from "../chunk-batcher";
import { JumpControls } from "./jump-controls";
import type { JumpEvent, JumpInput } from "./message-jump";
import { createMessageJump } from "./message-jump";
import { ownRowsOf } from "./own-messages";

// eslint-disable-next-line no-restricted-syntax -- react-native's primitives cannot load in Node; there is nothing to inject
vi.mock(import("react-native"), () => ({
    Modal: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
    Pressable: ({
        accessibilityLabel,
        accessibilityState,
        children,
        disabled,
        onPress,
        style,
    }: {
        accessibilityLabel?: string;
        accessibilityState?: { selected?: boolean };
        children: ReactNode;
        disabled?: boolean;
        onPress?: () => void;
        style?: { minHeight?: number; minWidth?: number };
    }) => (
        <button aria-label={accessibilityLabel} aria-pressed={accessibilityState?.selected} data-height={style?.minHeight} disabled={disabled} onClick={onPress} type="button">
            {children}
        </button>
    ),
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

// eslint-disable-next-line no-restricted-syntax -- the native list cannot load in Node
vi.mock(import("@legendapp/list/react-native"), () => ({
    LegendList: ({ data, ListHeaderComponent, renderItem }: { data: { id: string }[]; ListHeaderComponent?: ReactNode; renderItem: (info: { item: unknown }) => ReactNode }) => (
        <div>
            {ListHeaderComponent}
            {data.map((item) => createElement(Fragment, { key: item.id }, renderItem({ item })))}
        </div>
    ),
} as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("react-native-safe-area-context"), () => ({
    useSafeAreaInsets: () => {
        return { bottom: 0, left: 0, right: 0, top: 0 };
    },
} as never));

const row = (id: string, text: string, isOwn: boolean): ShownRow => {
    return { createdAt: 1, id, ...isOwn && { ownText: text || "Image" }, role: isOwn ? "user" : "assistant", shareText: text, status: "success", syncedAt: 1, text, threadId: "t1", updatedAt: 1 };
};
const ROWS = [row("q1", "Why is it blue?", true), row("a1", "Because.", false), row("q2", "And red?", true), row("a2", "Also.", false), row("q3", "", true)];

const page: { container?: HTMLElement; root?: Root } = {};
const seen = { events: [] as JumpEvent[], scrolls: [] as string[] };
const loadOlder = vi.fn<() => void>();
const toEnd = vi.fn<() => void>();

const show = (over: { isAtEnd?: boolean; isStreaming?: boolean; isWhole?: boolean; rows?: ShownRow[] } = {}) => {
    const { isAtEnd = false, isStreaming = false, isWhole = true, rows = ROWS } = over;
    const jump = createMessageJump();
    const input: JumpInput = {
        list: {
            has: () => true,
            hold: () => {},
            // The answer to the second question is on screen.
            measure: () => {
                return { height: 600, isAtEnd, isOnScreen: () => true, topOf: (id) => ({ q1: -2000, q2: -100, q3: 2000 })[id] };
            },
            scrollTo: async (id) => {
                seen.scrolls.push(id);
            },
        },
        onEvent: (event) => {
            seen.events.push(event);
        },
        read: () => {
            return { hasOlder: !isWhole, ids: ownRowsOf(rows).map(({ id }) => id), isWhole };
        },
        readOlder: async () => false,
    };

    act(() => {
        jump.update(input);
        page.root?.render(
            <JumpControls
                canLoadOlder={!isWhole}
                hasRoom
                isAtEnd={isAtEnd}
                isLoadingOlder={false}
                isStreaming={isStreaming}
                isWorking={isStreaming}
                jump={jump}
                onLoadOlder={loadOlder}
                onToEnd={toEnd}
                rows={rows}
            />,
        );
    });
};

const buttons = () => [...page.container?.querySelectorAll("button") ?? []];
const named = (name: string) => buttons().find((button) => (button.getAttribute("aria-label") ?? button.textContent) === name);
const press = async (name: string) => {
    await act(async () => named(name)?.click());
};
const names = () => buttons().map((button) => button.getAttribute("aria-label") ?? button.textContent);

describe(JumpControls, () => {
    beforeEach(() => {
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        Object.assign(seen, { events: [], scrolls: [] });
        loadOlder.mockReset();
        toEnd.mockReset();
        page.container = document.createElement("div");
        page.root = createRoot(page.container);
    });

    afterEach(() => {
        act(() => page.root?.unmount());
        vi.unstubAllGlobals();
    });

    it("names every control and where the person is, each 44 points high", () => {
        show();

        expect(names()).toStrictEqual(["Your previous message", "Your next message", "Your message 2 of 3", "Jump to the latest message"]);
        expect(page.container?.textContent).toContain("2 of 3");
        expect(buttons().every((button) => button.dataset.height === "44")).toBe(true);
    });

    it("goes to the message before, the one after and the end", async () => {
        show();
        await press("Your previous message");
        await press("Your next message");
        await press("Jump to the latest message");

        expect(seen.scrolls).toStrictEqual(["q2", "q3"]);
        expect(toEnd).toHaveBeenCalledOnce();
        expect(seen.events.map(({ kind }) => kind)).toStrictEqual(["went", "went"]);
    });

    it("shows nothing at the end of the chat, and the button alone while a reply is written there", () => {
        show({ isAtEnd: true });
        expect(buttons()).toHaveLength(0);

        show({ isAtEnd: true, isStreaming: true });
        expect(names()).toStrictEqual(["Working. Jump to the latest message"]);
    });

    it("keeps the button alone in a chat with no message of the person's", () => {
        show({ rows: [row("x1", "A colleague's", false), row("a1", "Because.", false)] });

        expect(names()).toStrictEqual(["Jump to the latest message"]);
        expect(page.container?.textContent).toBe("Jump to latest");
    });

    it("lists the person's messages, marks the one being read, and goes to the one picked", async () => {
        show();
        await press("Your message 2 of 3");

        const dialog = page.container?.querySelector("[role='dialog']");

        expect(dialog?.textContent).toContain("Why is it blue?");
        expect(dialog?.textContent).not.toContain("Because.");
        expect(dialog?.textContent).not.toContain("not loaded");
        expect(named("And red?")?.getAttribute("aria-pressed")).toBe("true");
        // A message with no words says what it is.
        expect(named("Image")).toBeDefined();

        await press("Why is it blue?");

        expect(seen.scrolls).toStrictEqual(["q1"]);
        expect(page.container?.querySelector("[role='dialog']")).toBeNull();
    });

    it("says that older messages are missing, in the counter and in the list, and reads them from there", async () => {
        show({ isWhole: false });
        expect(page.container?.textContent).toContain("2 of 3+");

        await press("Your message 2 of 3 loaded");
        expect(page.container?.textContent).toContain("Older messages are not loaded yet.");

        await press("Load older messages");
        expect(loadOlder).toHaveBeenCalledOnce();
    });

    it("closes the list with the chat's messages, as when it is locked elsewhere", async () => {
        show();
        await press("Your message 2 of 3");
        show({ rows: [] });

        expect(page.container?.querySelector("[role='dialog']")).toBeNull();
        expect(page.container?.textContent).not.toContain("Why is it blue?");
    });
});

/**
 * The `:shortcode` list takes a plain Enter, but not the repeat of the key that ran send-and-next: releasing Ctrl or Cmd before Enter
 * leaves a plain Enter repeating, and that must not insert the highlighted emoji. A fresh press afterwards picks as usual.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { holdSendAndNextKey, releaseSendAndNextKey } from "@/features/keyboard/lib/send-and-next-binding";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (value: number, forms: { one: string; other: string }) => forms.other.split("#").join(String(value)) };
});

const { loadEmojiIndex } = await import("./emoji-shortcode/emoji-index");
const { useEmojiShortcode } = await import("./use-emoji-shortcode");

describe("useEmojiShortcode and a held send-and-next key", () => {
    // The emoji data is a large import: loaded in the test, it can outlast waitFor on a busy machine.
    beforeAll(async () => {
        await loadEmojiIndex();
    });

    afterEach(() => {
        releaseSendAndNextKey();
    });

    const press = (init: KeyboardEventInit) => {
        const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "Enter", key: "Enter", ...init });

        act(() => {
            document.body.dispatchEvent(event);
        });

        return event;
    };

    it("ignores the held trigger's repeat, and picks again on a fresh press", async () => {
        const onReplace = vi.fn();

        const { result } = renderHook(() =>
            useEmojiShortcode({ enabled: true, focused: true, match: { from: 1, openable: true, query: "dog", to: 5 }, onReplace }),
        );

        await waitFor(() => expect(result.current.activeOptionId).toBeDefined());

        holdSendAndNextKey(new KeyboardEvent("keydown", { code: "Enter", ctrlKey: true, key: "Enter" }));

        const repeat = press({ repeat: true });

        expect(onReplace).not.toHaveBeenCalled();
        expect(repeat.defaultPrevented).toBe(false);

        // A fresh press ends the hold and selects.
        const fresh = press({});

        expect(onReplace).toHaveBeenCalledOnce();
        expect(fresh.defaultPrevented).toBe(true);
    });
});

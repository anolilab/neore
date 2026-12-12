// @vitest-environment jsdom

/**
 * A reply from an HTML answer page goes to its thread's composer, and only when it comes from the newest preview frame in the
 * exact shape, within the frame's limit.
 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PREVIEW_REPLY_MAX_PER_FRAME } from "../lib/preview-reply";
import { PREVIEW_MESSAGE_SOURCE } from "../lib/preview-srcdoc";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/features/chat/components/tooltip-icon-button", () => {
    return {
        default: ({ children, onClick }: { children: unknown; onClick?: () => void }) => (
            <button onClick={onClick} type="button">
                {children as never}
            </button>
        ),
    };
});

const prefillComposer = vi.fn();

vi.mock("@/features/chat/thread/composer-prefill", () => {
    return { prefillComposer };
});

const { default: CanvasCodePreview } = await import("./canvas-code-preview");

const reply = (text: unknown, overrides: Record<string, unknown> = {}) => {
    return { source: PREVIEW_MESSAGE_SOURCE, text, type: "reply", ...overrides };
};

/** A message from `source`, as the browser delivers a frame's `postMessage` to the app window. */
const deliver = (source: MessageEventSource | null, data: unknown) => {
    act(() => {
        globalThis.dispatchEvent(new MessageEvent("message", { data, source }));
    });
};

const mount = (threadId: string | null = "thread-1") => {
    render(<CanvasCodePreview content="<p>x</p>" language="html" threadId={threadId ?? undefined} title="Answer" />);

    const frame = screen.getByTitle<HTMLIFrameElement>("Preview of Answer");

    return { frameWindow: frame.contentWindow };
};

afterEach(() => {
    prefillComposer.mockReset();
});

describe("a reply from the preview page", () => {
    it("goes to the thread's composer when it comes from the newest frame", () => {
        const { frameWindow } = mount();

        deliver(frameWindow, reply("Option B"));

        expect(prefillComposer).toHaveBeenCalledExactlyOnceWith("thread-1", "Option B");
    });

    it("is ignored from any window that is not a preview frame", () => {
        mount();

        deliver(globalThis as unknown as Window, reply("Option B"));
        deliver(null, reply("Option B"));

        expect(prefillComposer).not.toHaveBeenCalled();
    });

    it("is ignored when its shape is wrong", () => {
        const { frameWindow } = mount();

        deliver(frameWindow, reply(7));
        deliver(frameWindow, reply("x", { type: "render" }));
        deliver(frameWindow, reply("x", { source: "other" }));
        deliver(frameWindow, reply("a".repeat(2001)));

        expect(prefillComposer).not.toHaveBeenCalled();
    });

    it("is ignored when the preview has no thread to answer into", () => {
        const { frameWindow } = mount(null);

        deliver(frameWindow, reply("Option B"));

        expect(prefillComposer).not.toHaveBeenCalled();
    });

    it("stops after the frame's limit", () => {
        const { frameWindow } = mount();

        for (let sent = 0; sent <= PREVIEW_REPLY_MAX_PER_FRAME; sent += 1) {
            deliver(frameWindow, reply(`Option ${String(sent)}`));
        }

        expect(prefillComposer).toHaveBeenCalledTimes(PREVIEW_REPLY_MAX_PER_FRAME);
    });
});

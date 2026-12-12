// @vitest-environment jsdom

/**
 * A reply from an HTML answer page goes to its thread's composer, and only when it comes from the preview frame on screen. The
 * shape and limit rules are tested with the parser (`preview-reply.test.ts`).
 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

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

const element = (content: string, threadId: string | null) => (
    <CanvasCodePreview content={content} language="html" threadId={threadId ?? undefined} title="Answer" />
);

const mount = (threadId: string | null = "thread-1") => {
    const view = render(element("<p>x</p>", threadId));

    return { frameWindow: screen.getByTitle<HTMLIFrameElement>("Preview of Answer").contentWindow, view };
};

afterEach(() => {
    prefillComposer.mockReset();
    vi.useRealTimers();
});

describe("a reply from the preview page", () => {
    it("goes to the thread's composer when it comes from the frame on screen", () => {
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

    it("is ignored when the person has not just acted on the page", () => {
        const { frameWindow } = mount();

        Object.defineProperty(globalThis.navigator, "userActivation", { configurable: true, value: { isActive: false } });
        onTestFinished(() => {
            Reflect.deleteProperty(globalThis.navigator, "userActivation");
        });

        deliver(frameWindow, reply("Option B"));

        expect(prefillComposer).not.toHaveBeenCalled();
    });

    it("is ignored when the preview has no thread to answer into", () => {
        const { frameWindow } = mount(null);

        deliver(frameWindow, reply("Option B"));

        expect(prefillComposer).not.toHaveBeenCalled();
    });

    it("comes only from the frame on screen while a replacement loads behind it, and from the replacement once it is shown", () => {
        vi.useFakeTimers();

        const { view } = mount();

        view.rerender(element("<p>y</p>", "thread-1"));
        act(() => {
            vi.advanceTimersByTime(200);
        });

        const [onScreen, loading] = screen.getAllByTitle<HTMLIFrameElement>("Preview of Answer");

        expect(loading).toBeDefined();

        deliver(loading?.contentWindow ?? null, reply("From the hidden frame"));
        deliver(onScreen?.contentWindow ?? null, reply("From the visible frame"));

        expect(prefillComposer.mock.calls).toStrictEqual([["thread-1", "From the visible frame"]]);

        // The replacement reports it has rendered: it takes the screen and the old frame goes.
        deliver(loading?.contentWindow ?? null, { source: PREVIEW_MESSAGE_SOURCE, type: "rendered" });
        deliver(onScreen?.contentWindow ?? null, reply("From the old frame"));
        deliver(loading?.contentWindow ?? null, reply("From the new frame"));

        expect(prefillComposer.mock.calls).toStrictEqual([
            ["thread-1", "From the visible frame"],
            ["thread-1", "From the new frame"],
        ]);
    });
});

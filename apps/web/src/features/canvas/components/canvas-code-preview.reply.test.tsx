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

const showInfo = vi.fn();

vi.mock("@/lib/toast", () => {
    return { showInfo };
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

/** The person used the page in `frame`: the focus is in it. */
const focusFrame = (frame: HTMLIFrameElement | undefined) => {
    act(() => {
        frame?.focus();
    });

    return frame?.contentWindow ?? null;
};

const mount = (threadId: string | null = "thread-1") => {
    const view = render(element("<p>x</p>", threadId));
    const frame = screen.getByTitle<HTMLIFrameElement>("Preview of Answer");

    return { frame, frameWindow: focusFrame(frame), view };
};

afterEach(() => {
    // A reply arms the held-Enter guard on the window; letting go of Enter ends it before the next test.
    globalThis.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter" }));
    prefillComposer.mockReset();
    vi.useRealTimers();
});

describe("a reply from the preview page", () => {
    it("is ignored from any window that is not a preview frame", () => {
        mount();

        deliver(globalThis as unknown as Window, reply("Option B"));
        deliver(null, reply("Option B"));

        expect(prefillComposer).not.toHaveBeenCalled();
    });

    it("holds back the repeats of a held Enter once it has taken a reply", () => {
        const { frameWindow } = mount();
        let reached = false;
        const listener = () => {
            reached = true;
        };

        deliver(frameWindow, reply("Option B"));
        document.addEventListener("keydown", listener);
        document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", repeat: true }));
        document.removeEventListener("keydown", listener);

        expect(reached).toBe(false);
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

    it("is ignored while the person types in the app, though the page has taken the focus", () => {
        const { frameWindow } = mount();

        globalThis.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
        deliver(frameWindow, reply("Option B"));
        expect(prefillComposer).not.toHaveBeenCalled();
        expect(showInfo).toHaveBeenCalledTimes(1);

        // Tab is how the keyboard gets into the page.
        globalThis.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
        deliver(frameWindow, reply("Option B"));
        expect(prefillComposer).toHaveBeenCalledTimes(1);
    });

    it("is ignored when the focus is not in the frame, as after a click elsewhere in the app", () => {
        const { frameWindow } = mount();
        const elsewhere = document.createElement("button");

        document.body.appendChild(elsewhere);
        act(() => {
            elsewhere.focus();
        });
        onTestFinished(() => {
            elsewhere.remove();
        });
        deliver(frameWindow, reply("Option B"));

        expect(prefillComposer).not.toHaveBeenCalled();
    });

    it("goes to the thread the frame was made for, though the canvas now belongs to another pane's chat", () => {
        const { frameWindow, view } = mount("thread-1");

        view.rerender(element("<p>x</p>", "thread-2"));
        deliver(frameWindow, reply("Option B"));

        expect(prefillComposer.mock.calls).toStrictEqual([["thread-1", "Option B"]]);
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

        // Even with the focus in the hidden frame, only the one on screen answers.
        deliver(focusFrame(loading), reply("From the hidden frame"));
        deliver(focusFrame(onScreen), reply("From the visible frame"));

        expect(prefillComposer.mock.calls).toStrictEqual([["thread-1", "From the visible frame"]]);

        // The replacement reports it has rendered: it takes the screen and the old frame goes.
        deliver(loading?.contentWindow ?? null, { source: PREVIEW_MESSAGE_SOURCE, type: "rendered" });
        deliver(focusFrame(onScreen), reply("From the old frame"));
        deliver(focusFrame(loading), reply("From the new frame"));

        expect(prefillComposer.mock.calls).toStrictEqual([
            ["thread-1", "From the visible frame"],
            ["thread-1", "From the new frame"],
        ]);
    });
});

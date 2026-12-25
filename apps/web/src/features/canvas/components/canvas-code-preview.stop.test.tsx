// @vitest-environment jsdom

/** Quoting a selection from the page, and stopping a page that holds up its thread. The rules for a message are tested with their parsers. */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FLOOD_PER_SECOND } from "../lib/preview-flood";
import { PREVIEW_MESSAGE_SOURCE, PREVIEW_SELECTION_MAX_LENGTH } from "../lib/preview-srcdoc";
import { PING_INTERVAL_MS, SLOW_PINGS, STUCK_PINGS } from "../lib/preview-watch";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { number: String },
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/features/chat/components/tooltip-icon-button", () => {
    return {
        default: ({ onClick, tooltip }: { onClick?: () => void; tooltip: string }) => <button aria-label={tooltip} onClick={onClick} type="button" />,
    };
});

const prefillComposer = vi.fn();

vi.mock("@/features/chat/thread/composer-prefill", () => {
    return { prefillComposer, useComposerTakesPrefill: () => true };
});

const { default: CanvasCodePreview } = await import("./canvas-code-preview");

const message = (type: string, extra: Record<string, unknown> = {}) => {
    return { source: PREVIEW_MESSAGE_SOURCE, type, ...extra };
};

const frame = () => screen.queryByTitle<HTMLIFrameElement>("Preview of Answer");

const deliver = (data: unknown) => {
    act(() => {
        globalThis.dispatchEvent(new MessageEvent("message", { data, source: frame()?.contentWindow }));
    });
};

const element = (content: string) => <CanvasCodePreview content={content} language="html" threadId="thread-1" title="Answer" />;

const wait = (ms: number) => {
    act(() => {
        vi.advanceTimersByTime(ms);
    });
};

beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
    vi.useRealTimers();
    prefillComposer.mockReset();
});

const person = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

describe("a selection in the preview page", () => {
    it("is quoted into the page's chat only when the person presses the app's button", async () => {
        render(element("<p>x</p>"));
        act(() => frame()?.focus());
        deliver(message("selection", { text: "Total: 42\nper year" }));

        expect(prefillComposer).not.toHaveBeenCalled();

        // A press right as the bar appears was meant for the page.
        await person().click(screen.getByRole("button", { name: "Quote in message" }));
        expect(prefillComposer).not.toHaveBeenCalled();

        wait(600);
        await person().click(screen.getByRole("button", { name: "Quote in message" }));

        expect(prefillComposer.mock.calls).toStrictEqual([["thread-1", "> Total: 42\n> per year\n\n"]]);
        expect(screen.queryByRole("button", { name: "Quote in message" })).toBeNull();
    });

    it("opens no bar for a page the person has not touched, and closes it when the selection is gone", () => {
        render(element("<p>x</p>"));
        deliver(message("selection", { text: "Read me" }));
        expect(screen.queryByText("“Read me”")).toBeNull();

        act(() => frame()?.focus());
        deliver(message("selection", { text: "Read me" }));
        expect(screen.getByText("“Read me”")).toBeTruthy();

        deliver(message("selection", { text: "" }));
        expect(screen.queryByText("“Read me”")).toBeNull();
    });

    it("holds back the repeats of a held Enter, which would send the draft from the composer", async () => {
        const reached = vi.fn();

        render(element("<p>x</p>"));
        act(() => frame()?.focus());
        deliver(message("selection", { text: "Total" }));
        wait(600);
        await person().click(screen.getByRole("button", { name: "Quote in message" }));
        document.addEventListener("keydown", reached);
        document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", repeat: true }));
        document.removeEventListener("keydown", reached);
        globalThis.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter" }));

        expect(reached).not.toHaveBeenCalled();
    });

    it("says that a selection is too long, and quotes nothing of it", async () => {
        render(element("<p>x</p>"));
        act(() => frame()?.focus());
        deliver(message("selection", { text: "a".repeat(PREVIEW_SELECTION_MAX_LENGTH + 1) }));

        wait(600);
        await person().click(screen.getByRole("button", { name: "Quote in message" }));

        expect(screen.getByText("This selection is too long to quote. Select less text.")).toBeTruthy();
        expect(prefillComposer).not.toHaveBeenCalled();
    });
});

describe("stopping a preview", () => {
    it("takes the page away when the person stops it, and brings it back with Run again", async () => {
        render(element("<p>x</p>"));

        await person().click(screen.getByRole("button", { name: "Stop preview" }));
        expect(frame()).toBeNull();

        await person().click(screen.getByRole("button", { name: "Run again" }));
        expect(frame()).not.toBeNull();
    });

    it("warns about a page that stopped answering, then stops it, and does not stop it again after Run again", async () => {
        render(element("<p>x</p>"));
        deliver(message("ready"));

        wait(PING_INTERVAL_MS * (SLOW_PINGS + 1));
        expect(screen.getByText("This page is slow to respond. Stop it if it holds up your computer.")).toBeTruthy();
        expect(frame()).not.toBeNull();

        wait(PING_INTERVAL_MS * STUCK_PINGS);
        expect(frame()).toBeNull();
        expect(screen.getByText("This page stopped responding, so its preview was stopped.")).toBeTruthy();

        await person().click(screen.getByRole("button", { name: "Run again" }));
        deliver(message("ready"));
        wait(PING_INTERVAL_MS * STUCK_PINGS * 2);
        expect(frame()).not.toBeNull();
    });

    it("gives a page whose shell does not load more time, then gives it up", () => {
        render(element("<p>x</p>"));

        wait(PING_INTERVAL_MS * STUCK_PINGS * 2);
        expect(frame()).not.toBeNull();

        wait(10_000);
        expect(frame()).toBeNull();
    });

    it("runs only the new version of a stopped page, never the stopped one again", async () => {
        const view = render(element("<p>loop</p>"));
        const stoppedFrame = frame();

        await person().click(screen.getByRole("button", { name: "Stop preview" }));
        view.rerender(element("<p>fixed</p>"));
        wait(1000);

        const frames = screen.getAllByTitle("Preview of Answer");

        expect(frames).toHaveLength(1);
        expect(frames[0]).not.toBe(stoppedFrame);

        const post = vi.spyOn(frame()!.contentWindow!, "postMessage");

        deliver(message("ready"));
        expect((post.mock.lastCall?.[0] as { html: string }).html).toContain("<p>fixed</p>");
    });

    it("runs a new version that finished streaming while the page was stopped", async () => {
        const view = render(element("<p>loop</p>"));

        await person().click(screen.getByRole("button", { name: "Stop preview" }));
        view.rerender(<CanvasCodePreview content="<p>fixed</p>" isStreaming language="html" threadId="thread-1" title="Answer" />);
        wait(1000);
        expect(frame()).toBeNull();

        view.rerender(element("<p>fixed</p>"));
        wait(1000);
        expect(frame()).not.toBeNull();
    });

    it("does not keep a page that owes an answer on screen beside its next version", () => {
        const view = render(element("<p>loop</p>"));
        const hung = frame();

        deliver(message("ready"));
        wait(PING_INTERVAL_MS * 2.8);
        view.rerender(element("<p>fixed</p>"));
        wait(200);

        const frames = screen.getAllByTitle("Preview of Answer");

        expect(frames).toHaveLength(1);
        expect(frames[0]).not.toBe(hung);
    });

    it("stops a page that floods the app with messages", () => {
        render(element("<p>x</p>"));

        const source = frame()?.contentWindow;

        act(() => {
            for (let index = 0; index <= FLOOD_PER_SECOND; index += 1) {
                globalThis.dispatchEvent(new MessageEvent("message", { data: message("ready"), source }));
            }
        });

        expect(frame()).toBeNull();
    });
});

// @vitest-environment jsdom

/** Requests that wait for a person show in the tray above the message box, and the first one is answered from the keyboard. */
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useId, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RequestCard } from "./request-card";
import RequestTray from "./request-tray";
import { REQUEST_KEY_DELAY_MS } from "./use-request-keys";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)) };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { threadId: "t1" };
        },
    };
});

const answered = vi.fn<(answer: string) => void>();

const Request = ({ name, open = true }: { name: string; open?: boolean }) => {
    const [clicks, setClicks] = useState(0);
    const [sent, setSent] = useState(false);
    const noteId = useId();
    const headingId = useId();
    const answer = (value: string) => {
        setClicks((count) => count + 1);
        answered(`${name}:${value}`);
    };

    return (
        <RequestCard isAnswered={sent} isOpen={open} labelledBy={headingId}>
            <p id={headingId}>{name}</p>
            <p>{`${String(clicks)} answers`}</p>
            <button data-request-primary="" onClick={() => answer("approve")} type="button">
                Approve
            </button>
            <button data-request-refuse="" onClick={() => answer("deny")} type="button">
                Deny
            </button>
            <button data-request-choice={2} onClick={() => answer("two")} type="button">
                Two
            </button>
            {/* As on the real cards, the answer's own button goes once it is sent, and the focus with it. */}
            {!sent && (
                <button onClick={() => setSent(true)} type="button">
                    Send
                </button>
            )}
            <input aria-label={`Note for ${name}`} id={noteId} />
        </RequestCard>
    );
};

const Chat = ({ first = true, open = true, tray = true }: { first?: boolean; open?: boolean; tray?: boolean }) => (
    <>
        <div data-testid="transcript">
            {first && <Request name="First" open={open} />}
            <Request name="Second" />
        </div>
        {tray && <RequestTray threadId="t1" />}
        <textarea aria-label="Message" />
    </>
);

const DIGIT = /^\d$/;

/** A key press with what a test gives it: a held key (`repeat`), or a digit by its place on another layout. */
// repo-rule-disable-next-line fire-event-for-user-input -- user-event cannot send `repeat`, nor a `code` that does not fit its key
const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(document.body, { code: DIGIT.test(key) ? `Digit${key}` : key, key, ...init });
/** The observer that notices a first card runs as a microtask; its keys count a moment later. */
const settle = async () => {
    await Promise.resolve();
    vi.advanceTimersByTime(REQUEST_KEY_DELAY_MS);
};
const tray = () => screen.getByRole("region", { name: "Requests waiting for you" });

describe("the request tray", () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["performance"] });
        answered.mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("shows open requests in order and links to them from the transcript", async () => {
        render(<Chat />);

        expect(within(tray()).getAllByRole("group")).toHaveLength(2);
        expect(within(screen.getByTestId("transcript")).queryByRole("group")).toBeNull();

        await userEvent.click(screen.getAllByRole("button", { name: "Go to the request" })[1] as HTMLElement);
        expect(within(tray()).getByRole("group", { name: "Second" }).matches(":focus")).toBe(true);
    });

    it("leaves a request in the transcript once it is answered, with its state, and where the chat has no tray", async () => {
        const { rerender } = render(<Chat />);

        const first = within(tray()).getByRole("group", { name: "First" });

        await userEvent.click(within(first).getByRole("button", { name: "Approve" }));
        rerender(<Chat open={false} />);

        const card = within(screen.getByTestId("transcript")).getByRole("group", { name: "First" });

        expect(within(card).getByText("1 answers")).toBeTruthy();

        rerender(<Chat tray={false} />);
        expect(within(screen.getByTestId("transcript")).getAllByRole("group")).toHaveLength(2);
    });

    it("answers the first request with Enter, Escape or a choice's number", async () => {
        render(<Chat />);
        await settle();

        press("Enter");
        press("Escape");
        press("2");
        press("3");

        expect(answered.mock.calls.flat()).toEqual(["First:approve", "First:deny", "First:two"]);
    });

    it("answers nothing while the person types, holds a key or a modifier, or a dialog is open", async () => {
        render(<Chat />);
        await settle();

        screen.getByRole("textbox", { name: "Message" }).focus();
        press("Enter");
        screen.getByRole("textbox", { name: "Message" }).blur();
        press("Enter", { repeat: true });
        press("Enter", { metaKey: true });

        render(<div aria-label="Settings" role="dialog" />);
        press("Enter");

        expect(answered).not.toHaveBeenCalled();
    });

    it("reads a digit by its place on the keyboard, and leaves the keys alone while text is selected", async () => {
        render(<Chat />);
        await settle();

        // The second digit key of a French keyboard.
        press("é", { code: "Digit2" });
        expect(answered.mock.calls.flat()).toEqual(["First:two"]);

        document.getSelection()?.selectAllChildren(screen.getByTestId("transcript"));
        press("Enter");
        document.getSelection()?.removeAllRanges();
        expect(answered).toHaveBeenCalledOnce();
    });

    it("hands the keys on once an answer is on its way, though its card is still there", async () => {
        render(<Chat />);
        const sending = within(tray()).getByRole("group", { name: "First" });

        await userEvent.click(within(sending).getByRole("button", { name: "Send" }));
        await settle();

        press("Enter");
        expect(answered.mock.calls.flat()).toEqual(["Second:approve"]);
        expect(screen.getByText("1 request is waiting for you")).toBeTruthy();
    });

    it("keeps the transcript's order when an earlier request shows later", () => {
        const { rerender } = render(<Chat first={false} />);

        rerender(<Chat />);

        const names = within(tray())
            .getAllByRole("textbox")
            .map((note) => note.getAttribute("aria-label"));

        expect(names).toEqual(["Note for First", "Note for Second"]);
    });

    it("keeps the focus where the person was when a card moves, and passes it on when a card goes", async () => {
        const { rerender } = render(<Chat tray={false} />);

        screen.getByRole("textbox", { name: "Note for First" }).focus();
        rerender(<Chat />);
        await Promise.resolve();
        expect(within(tray()).getByRole("textbox", { name: "Note for First" }).matches(":focus")).toBe(true);

        rerender(<Chat first={false} />);
        await Promise.resolve();
        expect(within(tray()).getByRole("group", { name: "Second" }).matches(":focus")).toBe(true);
    });

    it("gives the next request its keys only after a moment, so a double press answers one", async () => {
        const { rerender } = render(<Chat />);

        await settle();
        press("Enter");
        rerender(<Chat first={false} />);
        await Promise.resolve();

        press("Enter");
        expect(answered.mock.calls.flat()).toEqual(["First:approve"]);

        await settle();
        press("Enter");
        expect(answered.mock.calls.flat()).toEqual(["First:approve", "Second:approve"]);
    });
});

/** The question a person answers before an agent does something in their browser: what a click says yes to, and when. */
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Answer, Question } from "./agent";
import { QuestionCard } from "./QuestionCard";
import { SETTLE_MS } from "./questions";

let root: Root;
let place: HTMLElement;
let grants: boolean;
const request = vi.fn(async (_wanted: { origins: string[] }) => grants);
const remove = vi.fn(async (_wanted: { origins: string[] }) => true);
const onAnswer = vi.fn((_id: string, _answer: Answer) => true);
const onStop = vi.fn();
/** How much of the list is below what the box shows. */
let below: number;

const QUESTION: Question = {
    address: "https://mail.example/inbox",
    agent: "Ada",
    chat: "Invoices",
    host: "mail.example",
    id: "c1",
    lines: [{ text: "Type “a” into the text field “To”" }, { text: "Click the button “Send”" }],
    tainted: false,
    thread: "t1",
};

const show = async (fields: Partial<Question> = {}) => {
    await act(async () => {
        root.render(<QuestionCard onAnswer={onAnswer} onStop={onStop} open={{ question: { ...QUESTION, ...fields }, shownAt: 0, until: 1 }} />);
    });
};

const button = (name: string): HTMLButtonElement => [...place.querySelectorAll("button")].find((one) => one.textContent === name)!;

const click = async (element: HTMLElement) => {
    await act(async () => {
        element.click();
        await vi.advanceTimersByTimeAsync(0);
    });
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("chrome", {
        permissions: {
            getAll: async () => {
                return { origins: ["https://mail.example/*", "https://backend.example/*", "https://*/*"] };
            },
            remove,
            request,
        },
        runtime: {
            getManifest: () => {
                return { host_permissions: ["https://backend.example/*"] };
            },
        },
        storage: {
            local: {
                get: async () => {
                    return {};
                },
            },
        },
    });
    // jsdom lays nothing out.
    below = 0;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => below);
    vi.stubGlobal(
        "ResizeObserver",
        // eslint-disable-next-line prefer-arrow-callback -- a stand-in that is made with `new`
        function ResizeObserverStandIn(changed: () => void) {
            return { disconnect: () => {}, observe: changed };
        },
    );
    // jsdom has the element and not its methods.
    HTMLDialogElement.prototype.showModal = () => {
        place.querySelector("dialog")?.setAttribute("open", "");
    };
    grants = true;
    request.mockClear();
    remove.mockClear();
    onAnswer.mockReset().mockReturnValue(true);
    onStop.mockClear();
    place = document.createElement("div");
    document.body.append(place);
    root = createRoot(place);
});

afterEach(async () => {
    await act(async () => root.unmount());
    place.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("the question before a call", () => {
    it("shows every step and the site, and takes a yes only once it could be read", async () => {
        await show();

        expect(place.textContent).toContain("Ada wants to use mail.example");
        expect([...place.querySelectorAll("li")].map((line) => line.textContent)).toEqual(QUESTION.lines.map(({ text }) => text));
        expect(button("Allow once").disabled).toBe(true);

        await act(async () => vi.advanceTimersByTime(SETTLE_MS));
        await click(button("Allow once"));
        expect(onAnswer).toHaveBeenCalledExactlyOnceWith("c1", { allowed: true });
        expect(request).not.toHaveBeenCalled();
    });

    it("asks the browser for a new site by its name, and only the browser's yes is one", async () => {
        await show({ allowSite: { origin: "https://mail.example/*" } });
        await act(async () => vi.advanceTimersByTime(SETTLE_MS));

        grants = false;
        await click(button("Allow site"));
        expect(request).toHaveBeenCalledWith({ origins: ["https://mail.example/*"] });
        expect(onAnswer).not.toHaveBeenCalled();
        expect(place.textContent).toContain("did not get your permission");

        grants = true;
        await click(button("Allow site"));
        // Reading without a question is the person's own tick, never the default.
        expect(onAnswer).toHaveBeenLastCalledWith("c1", { allowed: true, mode: "ask" });

        await click(place.querySelector("input")!);
        await click(button("Allow site"));
        expect(onAnswer).toHaveBeenLastCalledWith("c1", { allowed: true, mode: "read" });
    });

    it("keeps no permission of the browser that came after the question was over", async () => {
        onAnswer.mockReturnValue(false);
        await show({ allowSite: { origin: "https://mail.example/*" } });
        await act(async () => vi.advanceTimersByTime(SETTLE_MS));
        await click(button("Allow site"));

        expect(remove).toHaveBeenCalledExactlyOnceWith({ origins: ["https://mail.example/*"] });
    });

    it("takes no yes before the last step was on screen, and has all of a cut one in reach", async () => {
        const whole = `Type “${"a".repeat(4000)}” into the text field “To”`;

        below = 500;
        await show({
            lines: [
                { text: "Type “aaa … aaa” (4000 characters) into the text field “To”", whole },
                { text: "Click the button “Delete account”" },
                { text: "Read the page afterwards" },
            ],
        });
        await act(async () => vi.advanceTimersByTime(SETTLE_MS));

        expect(place.textContent).toContain("3 steps");
        expect(place.textContent).toContain("https://mail.example/inbox");
        await click(button("Show all of it"));
        expect(place.querySelector("li")?.textContent).toBe(whole);

        expect(button("Allow once").disabled).toBe(true);
        below = 0;
        await act(async () => place.querySelector("ol")!.dispatchEvent(new Event("scroll", { bubbles: true })));
        expect(button("Allow once").disabled).toBe(false);
    });

    it("has Stop in reach while everything behind it is not", async () => {
        await show();
        await click(button("Stop agents"));
        expect(onStop).toHaveBeenCalledOnce();
    });

    it("says when the chat holds outside text, and declines at once", async () => {
        await show({ tainted: true });

        expect(place.textContent).toContain("text you did not write");
        await click(button("Don’t allow"));
        expect(onAnswer).toHaveBeenCalledExactlyOnceWith("c1", { allowed: false, reason: "denied" });
    });
});

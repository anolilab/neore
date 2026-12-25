/** The question a person answers before an agent does something in their browser: what a click says yes to, and when. */
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Question } from "./agent";
import { QuestionCard } from "./QuestionCard";
import { SETTLE_MS } from "./questions";

let root: Root;
let place: HTMLElement;
let grants: boolean;
const request = vi.fn(async (_wanted: object) => grants);
const onAnswer = vi.fn();

const QUESTION: Question = {
    agent: "Ada",
    chat: "Invoices",
    host: "mail.example",
    id: "c1",
    lines: ["Type “a” into the text field “To”", "Click the button “Send”"],
    tainted: false,
};

const show = async (fields: Partial<Question> = {}) => {
    await act(async () => {
        root.render(<QuestionCard onAnswer={onAnswer} open={{ question: { ...QUESTION, ...fields }, shownAt: 0, until: 1 }} />);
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
    vi.stubGlobal("chrome", { permissions: { request } });
    // jsdom has the element and not its methods.
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
        this.open = true;
    };
    grants = true;
    request.mockClear();
    onAnswer.mockClear();
    place = document.body.appendChild(document.createElement("div"));
    root = createRoot(place);
});

afterEach(async () => {
    await act(async () => root.unmount());
    place.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("the question before a call", () => {
    it("shows every step and the site, and takes a yes only once it could be read", async () => {
        await show();

        expect(place.textContent).toContain("Ada wants to use mail.example");
        expect([...place.querySelectorAll("li")].map((line) => line.textContent)).toEqual(QUESTION.lines);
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

    it("says when the chat holds outside text, and declines at once", async () => {
        await show({ tainted: true });

        expect(place.textContent).toContain("text you did not write");
        await click(button("Don’t allow"));
        expect(onAnswer).toHaveBeenCalledExactlyOnceWith("c1", { allowed: false, reason: "denied" });
    });
});

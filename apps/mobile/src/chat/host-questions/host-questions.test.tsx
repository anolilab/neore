// @vitest-environment jsdom
import type { HostQuestionField } from "@neore/backend/acp/question-answers";
import type { SavedHostQuestion } from "@neore/backend/agent/ui-messages";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { QuestionClient } from "./api";
import { HostQuestionList } from "./host-questions-list";
import { HostQuestionsRecord } from "./host-questions-record";
import { hostQuestionText } from "./text";
import { SENT_PATIENCE_MS } from "./use-host-questions";

const harness = vi.hoisted(() => {
    return {
        accessibilityFocus: vi.fn<(...args: unknown[]) => void>(),
        announce: vi.fn<(...args: unknown[]) => void>(),
        mutation: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
        onData: undefined as ((questions: unknown[] | undefined) => void) | undefined,
        onError: undefined as ((error: unknown) => void) | undefined,
        scrollTo: vi.fn<(...args: unknown[]) => void>(),
        viewFocus: vi.fn<() => void>(),
    };
});

// The native primitives as DOM elements: what a person reads and presses is what is asserted.
// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: { announceForAccessibility: (...arguments_: unknown[]) => harness.announce(...arguments_), setAccessibilityFocus: (...arguments_: unknown[]) => harness.accessibilityFocus(...arguments_) },
    findNodeHandle: () => 1,
    Pressable: ({ accessibilityRole, accessibilityState, children, disabled, onPress }: { accessibilityRole?: string; accessibilityState?: { checked?: boolean }; children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
        <button aria-checked={accessibilityState?.checked} disabled={disabled} onClick={onPress} role={accessibilityRole === "button" ? undefined : accessibilityRole} type="button">
            {children}
        </button>
    ),
    ScrollView: ({ accessibilityLabel, children, ref }: { accessibilityLabel?: string; children: ReactNode; ref?: (node: HTMLElement | null) => void }) => (
        <div
            aria-label={accessibilityLabel}
            ref={(node) => {
                if (node) {
                    Object.assign(node, { scrollTo: harness.scrollTo });
                }

                if (typeof ref === "function") {
                    ref(node);
                } else if (ref) {
                    Reflect.set(ref, "current", node);
                }
            }}
        >
            {children}
        </div>
    ),
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    TextInput: ({ accessibilityLabel, onChangeText, ref, value }: { accessibilityLabel?: string; onChangeText?: (text: string) => void; ref?: never; value?: string }) => (
        <input aria-label={accessibilityLabel} onChange={(event) => onChangeText?.(event.target.value)} ref={ref} value={value} />
    ),
    useColorScheme: () => "light",
    useWindowDimensions: () => { return { height: 800, width: 400 }; },
    View: ({ accessibilityLabel, children, ref }: { accessibilityLabel?: string; children: ReactNode; ref?: (node: HTMLElement | null) => void }) => (
        <div
            aria-label={accessibilityLabel}
            ref={(node) => {
                if (node) {
                    // A native `View` has no `focus()` that does anything, and measures itself against the list.
                    Object.assign(node, { focus: harness.viewFocus, measureLayout: (_to: unknown, ok: (x: number, y: number) => void) => ok(0, 120) });
                }

                ref?.(node);
            }}
        >
            {children}
        </div>
    ),
} as never));

const FIELDS: HostQuestionField[] = [
    { id: "f0", kind: "text", label: "Branch", required: true },
    { choices: ["Fast", "Safe"], id: "f1", kind: "choice", label: "Mode", required: false },
    { id: "f2", kind: "boolean", label: "Run tests", required: false },
];

/** The server's clock is an hour ahead of the phone's, and a question ends six minutes after it was read. */
const wait = () => {
    const now = Date.now() + 60 * 60_000;

    return { expiresAt: now + 6 * 60_000, now };
};

const question = (requestId: string) => {
    return { ...wait(), fields: FIELDS, message: `Which branch? (${requestId})`, requestId };
};

const client = {
    mutation: (...args: unknown[]) => harness.mutation(...args),
    subscribe: (_query: unknown, _args: unknown, onData: (questions: unknown[] | undefined) => void, options: { onError: (error: unknown) => void }) => {
        harness.onData = onData;
        harness.onError = options.onError;

        return () => {};
    },
} as unknown as QuestionClient;

const Probe = ({ canWrite = true, enabled = true }: { canWrite?: boolean; enabled?: boolean }) => (
    <HostQuestionList agent="Agent" canWrite={canWrite} client={() => client} enabled={enabled} locale="en" text={hostQuestionText("en")} threadId="t1" />
);

const mounted: { container?: HTMLElement; root?: Root } = {};

const mount = (props: { canWrite?: boolean; enabled?: boolean } = {}) => {
    act(() => {
        mounted.root?.render(createElement(Probe, props));
    });
};

const waiting = (...ids: string[]) => {
    act(() => harness.onData?.(ids.map((id) => question(id))));
};

const text = () => mounted.container?.textContent ?? "";
const cards = (): HTMLElement[] => [...mounted.container?.querySelectorAll<HTMLElement>(":scope [aria-label='Questions from the agent'] > div") ?? []];
const inputIn = (card: HTMLElement, label: string) => card.querySelector<HTMLInputElement>(`input[aria-label='${CSS.escape(label)} (required)'], input[aria-label='${CSS.escape(label)}']`);
const button = (card: HTMLElement, name: string) => [...card.querySelectorAll("button")].find((candidate) => candidate.textContent === name);

const type = (input: HTMLInputElement | null | undefined, value: string) => {
    act(() => {
        // React tracks the value itself: set it through the prototype so the change event is seen.
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
        input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
};

const press = async (target: Element | undefined) => {
    await act(async () => {
        target?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
};

beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    harness.mutation.mockReset();
    harness.announce.mockReset();
    harness.accessibilityFocus.mockReset();
    harness.scrollTo.mockReset();
    harness.viewFocus.mockReset();
    harness.onData = undefined;
    harness.onError = undefined;
    mounted.container = document.createElement("div");
    document.body.append(mounted.container);
    mounted.root = createRoot(mounted.container);
});

afterEach(() => {
    act(() => mounted.root?.unmount());
    mounted.container?.remove();
    vi.useRealTimers();
});

describe("a coding agent's form question on the phone", () => {
    it("shows the agent's message, a control per field, the required mark, and the line about passwords", () => {
        mount();
        waiting("r1");

        expect(text()).toContain("Agent has a question");
        expect(text()).toContain("Which branch? (r1)");
        expect(inputIn(cards()[0] as HTMLElement, "Branch")).not.toBeNull();
        expect(text()).toContain("Fast");
        expect(text()).toContain("Yes");
        expect(text()).toContain("Do not type passwords or keys here.");
        expect(text()).toContain("*");
    });

    it("shows nothing while no turn is live, and nothing once the chat is refused", () => {
        mount({ enabled: false });

        expect(harness.onData).toBeUndefined();
        expect(text()).toBe("");

        mount();
        waiting("r1");

        expect(cards()).toHaveLength(1);

        act(() => harness.onError?.({ code: "FORBIDDEN" }));

        expect(cards()).toHaveLength(0);
    });

    it("counts down on the phone's own clock, and tells a screen reader only when a step begins", () => {
        vi.useFakeTimers();
        mount();
        waiting("r1");

        expect(text()).toContain("Expires in 6:00");

        act(() => vi.advanceTimersByTime(30_000));
        expect(harness.announce).not.toHaveBeenCalled();

        act(() => vi.advanceTimersByTime(31_000));
        expect(text()).toContain("Answer soon: expires in 4:59");
        expect(harness.announce.mock.calls).toEqual([["Less than 5 minutes left to answer."]]);

        act(() => vi.advanceTimersByTime(5 * 60_000));
        expect(text()).toContain("The time to answer is up.");
        // The computer decides when it is over: the card stays open until it says so.
        expect(button(cards()[0] as HTMLElement, "Send answer")?.disabled).toBe(false);
    });

    it("says so when the questions cannot be read, and reads them again when asked", async () => {
        mount();
        act(() => harness.onError?.(new Error("Server Error")));

        expect(text()).toContain("Could not load the agent’s questions.");

        const failed = harness.onData;

        await press([...mounted.container?.querySelectorAll("button") ?? []].find((candidate) => candidate.textContent === "Try again"));

        expect(harness.onData).not.toBe(failed);
        expect(text()).toBe("");

        waiting("r1");
        // A failure after an answer leaves what is on screen.
        act(() => harness.onError?.(new Error("Server Error")));
        expect(cards()).toHaveLength(1);
    });

    it("sends the typed answer once, as the shared draft builds it", async () => {
        mount();
        waiting("r1");
        harness.mutation.mockResolvedValue({ sent: true });

        const [card] = cards() as [HTMLElement];

        type(inputIn(card, "Branch"), "main");
        await press(button(card, "Safe"));
        await press(button(card, "Send answer"));
        await press(button(card, "Send answer"));

        expect(harness.mutation).toHaveBeenCalledOnce();
        expect(harness.mutation.mock.calls[0]?.[1]).toStrictEqual({
            action: "accept",
            answers: [
                { id: "f0", value: "main" },
                { id: "f1", value: [1] },
            ],
            requestId: "r1",
            threadId: "t1",
        });
        expect(harness.mutation.mock.calls[0]?.[2]).toStrictEqual({ onlineOnly: true });
        expect(text()).toContain("Answer sent. Continuing.");
    });

    it("sends a decline with no answers", async () => {
        mount();
        waiting("r1");
        harness.mutation.mockResolvedValue({ sent: true });
        await press(button(cards()[0] as HTMLElement, "Decline"));

        expect(harness.mutation.mock.calls[0]?.[1]).toStrictEqual({ action: "decline", requestId: "r1", threadId: "t1" });
    });

    it("judges the form first: an error under the field, focus on it, and nothing sent", async () => {
        mount();
        waiting("r1");

        const [card] = cards() as [HTMLElement];

        await press(button(card, "Send answer"));

        expect(harness.mutation).not.toHaveBeenCalled();
        expect(text()).toContain("This answer is required.");
        expect(document.activeElement).toBe(inputIn(card, "Branch"));
    });

    it("sends a card's defaults and shows them before anything is typed", async () => {
        mount();
        act(() => harness.onData?.([{ ...wait(), fields: [{ default: "main", id: "f0", kind: "text", label: "Branch", required: true }], message: "Q", requestId: "r1" }]));
        harness.mutation.mockResolvedValue({ sent: true });

        const [card] = cards() as [HTMLElement];

        expect(inputIn(card, "Branch")?.value).toBe("main");

        await press(button(card, "Send answer"));

        expect(harness.mutation.mock.calls[0]?.[1]).toMatchObject({ answers: [{ id: "f0", value: "main" }] });
    });

    it("moves focus once per refused submit, not on each edit after it", async () => {
        mount();
        waiting("r1");

        const [card] = cards() as [HTMLElement];
        const focus = vi.spyOn(inputIn(card, "Branch") as HTMLInputElement, "focus");

        await press(button(card, "Send answer"));

        expect(focus).toHaveBeenCalledOnce();

        type(inputIn(card, "Branch"), "");
        type(inputIn(card, "Branch"), "a");

        expect(focus).toHaveBeenCalledOnce();

        type(inputIn(card, "Branch"), "");
        await press(button(card, "Send answer"));

        expect(focus).toHaveBeenCalledTimes(2);
    });

    it("gives a refused choice accessibility focus, scrolls to it and names it in the announcement", async () => {
        mount();
        act(() => harness.onData?.([{ ...wait(), fields: [{ choices: ["Fast", "Safe"], id: "f1", kind: "choice", label: "Mode", required: true }], message: "Q", requestId: "r1" }]));
        await press(button(cards()[0] as HTMLElement, "Send answer"));

        expect(harness.viewFocus).not.toHaveBeenCalled();
        expect(harness.accessibilityFocus).toHaveBeenCalledOnce();
        expect(harness.scrollTo).toHaveBeenCalledWith({ animated: true, y: 112 });
        expect(harness.announce.mock.calls[0]?.[0]).toContain("Mode");
    });

    it("keeps a card out of the list when its answer settles after the question left", async () => {
        vi.useFakeTimers();
        mount();
        waiting("r1");

        const { promise, resolve: settle } = Promise.withResolvers<unknown>();

        harness.mutation.mockReturnValue(promise);
        type(inputIn(cards()[0] as HTMLElement, "Branch"), "main");
        await press(button(cards()[0] as HTMLElement, "Send answer"));
        waiting();
        await act(async () => {
            settle({ sent: true });
            await vi.advanceTimersByTimeAsync(SENT_PATIENCE_MS + 1);
        });
        waiting("r1");

        expect(inputIn(cards()[0] as HTMLElement, "Branch")?.value).toBe("");
        expect(text()).not.toContain("did not take the answer");
        expect(text()).not.toContain("Answer sent");
    });

    it.each([
        ["secret", "That looks like a password or a key."],
        ["not_waiting", "This question was already answered."],
        ["offline", "Your computer is offline."],
        ["outdated", "out of date"],
        ["busy", "Your computer is busy."],
        ["too_long", "too long to send together"],
    ])("says a %s refusal in plain words and keeps what was typed", async (reason, words) => {
        mount();
        waiting("r1");
        harness.mutation.mockResolvedValue({ reason, sent: false });

        const [card] = cards() as [HTMLElement];

        type(inputIn(card, "Branch"), "my text");
        await press(button(card, "Send answer"));

        expect(text()).toContain(words);
        expect(inputIn(card, "Branch")?.value).toBe("my text");
        expect(button(card, "Send answer")?.disabled).toBe(false);
    });

    it("keeps the draft and says so when the call itself fails", async () => {
        mount();
        waiting("r1");
        harness.mutation.mockRejectedValue(new Error("Server Error"));

        const [card] = cards() as [HTMLElement];

        type(inputIn(card, "Branch"), "kept");
        await press(button(card, "Send answer"));

        expect(text()).toContain("Could not send your answer.");
        expect(text()).not.toContain("Server Error");
        expect(inputIn(card, "Branch")?.value).toBe("kept");
    });

    it("keeps two cards apart: one's send and failure do not touch the other's draft or buttons", async () => {
        mount();
        waiting("r1", "r2");
        harness.mutation.mockResolvedValue({ reason: "busy", sent: false });

        const [first, second] = cards() as [HTMLElement, HTMLElement];

        type(inputIn(first, "Branch"), "one");
        type(inputIn(second, "Branch"), "two");
        await press(button(first, "Send answer"));

        expect(first.textContent).toContain("Your computer is busy.");
        expect(second.textContent).not.toContain("Your computer is busy.");
        expect(inputIn(second, "Branch")?.value).toBe("two");
        expect(button(second, "Send answer")?.disabled).toBe(false);
    });

    it("keeps the draft when the live query answers again, and drops a card whose question ended", () => {
        mount();
        waiting("r1", "r2");
        type(inputIn(cards()[0] as HTMLElement, "Branch"), "typed");
        waiting("r1", "r2");

        expect(inputIn(cards()[0] as HTMLElement, "Branch")?.value).toBe("typed");

        waiting("r2");
        waiting("r1", "r2");

        // r1 ended and came back as a new question: it starts from its defaults, not from the old draft.
        expect(inputIn(cards()[0] as HTMLElement, "Branch")?.value).toBe("");
    });

    it("opens a taken answer again when the question is still waiting after the patience has passed", async () => {
        vi.useFakeTimers();
        mount();
        waiting("r1");
        harness.mutation.mockResolvedValue({ sent: true });

        const [card] = cards() as [HTMLElement];

        type(inputIn(card, "Branch"), "main");
        await press(button(card, "Send answer"));

        expect(button(card, "Send answer")?.disabled).toBe(true);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(SENT_PATIENCE_MS + 1);
        });

        expect(text()).toContain("Your computer did not take the answer. Send it again.");
        expect(button(card, "Send answer")?.disabled).toBe(false);
        expect(inputIn(card, "Branch")?.value).toBe("main");
    });

    it("turns the buttons off while the phone cannot write", () => {
        mount({ canWrite: false });
        waiting("r1");

        expect(button(cards()[0] as HTMLElement, "Send answer")?.disabled).toBe(true);
        expect(button(cards()[0] as HTMLElement, "Decline")?.disabled).toBe(true);
    });
});

describe(HostQuestionsRecord, () => {
    it("shows each saved question with how it ended and its answers, a yes or no worded here, and no control", () => {
        const questions: SavedHostQuestion[] = [
            {
                answers: [
                    { note: "main", question: "Branch", selected: [] },
                    { question: "Mode", selected: ["Safe"] },
                    { question: "Run tests", selected: [], value: true },
                    { question: "Ratio", selected: [], value: 1.5 },
                    { question: "Retries", selected: [], value: 0 },
                    { question: "Port", selected: [], value: 8080 },
                    { format: "date", note: "2026-12-24", question: "Release", selected: [] },
                ],
                message: "Which branch?",
                requestId: "r1",
                state: "answered",
            },
            { message: "Anything else?", requestId: "r2", state: "declined" },
            { message: "Push it?", requestId: "r4", state: "unrecorded" },
            {
                answers: [
                    { question: "Pick", selected: ["A"] },
                    { question: "Pick", selected: ["A"] },
                ],
                message: "Twice?",
                requestId: "r3",
                state: "answered",
            },
        ] as SavedHostQuestion[];

        const complaints = vi.spyOn(console, "error").mockImplementation(() => {});

        act(() => mounted.root?.render(createElement(HostQuestionsRecord, { locale: "de", questions })));

        expect(complaints).not.toHaveBeenCalled();
        complaints.mockRestore();

        expect(text()).toContain("Beantwortet");
        expect(text()).toContain("Which branch?");
        expect(text()).toContain("Branch: main");
        expect(text()).toContain("Mode: Safe");
        expect(text()).toContain("Run tests: Ja");
        expect(text()).toContain("Ratio: 1,5");
        expect(text()).toContain("Retries: 0");
        expect(text()).toContain("Port: 8080");
        expect(text()).toContain("Release: 24.12.2026");
        expect(text()).toContain("Keine Antwort erfasst");
        expect(text()).toContain("Abgelehnt");
        expect(mounted.container?.querySelectorAll("button")).toHaveLength(0);
        expect(text().match(/Pick: A/gu)).toHaveLength(2);
    });
});

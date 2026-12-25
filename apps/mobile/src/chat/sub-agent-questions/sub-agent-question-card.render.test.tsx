// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SubAgentQuestion } from "./api";
import { SubAgentQuestionCard } from "./sub-agent-question-card";
import { subAgentQuestionText } from "./text";

const { mutation } = vi.hoisted(() => {
    return { mutation: vi.fn() };
});

// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the card imports the client itself
vi.mock(
    import("@/lib/lunora"),
    () =>
        ({
            getClient: () => {
                return { mutation };
            },
        }) as never,
);

// The native primitives as plain DOM elements; react-native's own cannot load in Node.
// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the card imports the primitives itself
vi.mock(
    import("react-native"),
    () =>
        ({
            AccessibilityInfo: { announceForAccessibility: vi.fn() },
            Pressable: ({ children, disabled, onPress }: { children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
                <button disabled={disabled} onClick={onPress} type="button">
                    {children}
                </button>
            ),
            Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
            TextInput: ({ editable, value }: { editable?: boolean; value?: string }) => <input disabled={editable === false} readOnly value={value} />,
            View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        }) as never,
);

const text = subAgentQuestionText();
const mounted: Root[] = [];

const single: SubAgentQuestion = {
    approvalId: "approval-1",
    childThreadId: "child-thread",
    othersOpen: 0,
    question: { choices: ["Red", "Blue"], question: "Which colour?" },
    runId: "run-1",
    skillSlug: null,
};

const several: SubAgentQuestion = {
    ...single,
    othersOpen: 2,
    question: {
        questions: [
            { choices: ["a", "b"], multiSelect: true, question: "Pick letters" },
            { choices: ["x", "y"], multiSelect: false, question: "Pick one" },
        ],
    },
    skillSlug: "tidy",
};

const mount = (request: SubAgentQuestion, props: { canWrite?: boolean } = {}) => {
    const node = document.createElement("div");
    const root = createRoot(node);

    document.body.append(node);
    mounted.push(root);
    act(() => {
        root.render(<SubAgentQuestionCard canWrite={props.canWrite ?? true} request={request} writeReason="Unavailable offline. Reconnect to send." />);
    });
};

const button = (label: string): HTMLButtonElement => {
    const found = [...document.body.querySelectorAll("button")].find((element) => element.textContent === label);

    if (!found) {
        throw new Error(`No button "${label}" in: ${document.body.textContent}`);
    }

    return found;
};

const press = async (label: string) => {
    await act(async () => {
        button(label).click();
    });
};

beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    mutation.mockReset();
    mutation.mockResolvedValue({ alreadyResolved: false, streamId: null });
});

afterEach(() => {
    act(() => {
        for (const root of mounted) {
            root.unmount();
        }
    });
    mounted.length = 0;
    document.body.replaceChildren();
});

describe("the sub-agent question card", () => {
    it("answers a pick on the CHILD's thread, online only, with `answer` and no files", async () => {
        mount(single);

        await press("Blue");

        expect(mutation).toHaveBeenCalledTimes(1);
        expect(mutation).toHaveBeenCalledWith(expect.anything(), { answer: "Blue", approvalId: "approval-1", threadId: "child-thread" }, { onlineOnly: true });
        expect(document.body.textContent).toContain(text.sent);
    });

    it("sends one answer for two presses in one frame", async () => {
        mount(single);

        // Both presses land inside one act scope, as two presses in a frame do on the phone: no render lands between them.
        act(() => {
            button("Red").click();
            button("Blue").click();
        });
        await act(async () => undefined);

        expect(mutation).toHaveBeenCalledTimes(1);
    });

    it("dismisses with `answer: null`, never `answers`", async () => {
        mount(single);

        await press(text.dismiss);

        expect(mutation).toHaveBeenCalledWith(expect.anything(), { answer: null, approvalId: "approval-1", threadId: "child-thread" }, { onlineOnly: true });
        expect(document.body.textContent).toContain(text.dismissed);
    });

    it("sends a card of several as `answers`, one per question, and says the others close", async () => {
        mount(several);

        expect(document.body.textContent).toContain(`/tidy ${text.headingMany.replace("{name} ", "")}`);
        expect(document.body.textContent).toContain(text.othersWaiting);
        expect(button(text.send).disabled).toBe(true);

        await press("a");
        await press("b");
        await press("y");
        await press(text.send);

        expect(mutation).toHaveBeenCalledWith(
            expect.anything(),
            { answers: [{ selected: ["a", "b"] }, { selected: ["y"] }], approvalId: "approval-1", threadId: "child-thread" },
            { onlineOnly: true },
        );
    });

    it("puts the form back with the reason when the send fails", async () => {
        mutation.mockRejectedValueOnce(new Error("boom"));
        mount(single);

        await press("Red");

        expect(document.body.textContent).toContain(text.failed);
        expect(document.body.textContent).not.toContain("boom");
        // The form is still there to try again.
        expect(button("Red").disabled).toBe(false);
    });

    it("treats a question another screen already answered as done", async () => {
        mutation.mockResolvedValueOnce({ alreadyResolved: true, streamId: null });
        mount(single);

        await press("Red");

        expect(document.body.textContent).toContain(text.alreadyAnswered);
    });

    it("sends nothing while offline and says why", async () => {
        mount(single, { canWrite: false });

        expect(document.body.textContent).toContain("Unavailable offline. Reconnect to send.");
        expect(button("Red").disabled).toBe(true);

        await press("Red");

        expect(mutation).not.toHaveBeenCalled();
    });
});

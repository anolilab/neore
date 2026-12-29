// @vitest-environment jsdom

import type { HostQuestionField } from "@neore/backend/acp/question-answers";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { HostQuestionView } from "./host-question-card";
import HostQuestionCard from "./host-question-card";

const lingui = vi.hoisted(() => {
    return { locale: "en" };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: lingui.locale }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const FIELDS: HostQuestionField[] = [
    { description: "No spaces", id: "f0", kind: "text", label: "Branch name", required: true },
    { choices: ["Fast", "Safe"], id: "f1", kind: "choice", label: "Mode", required: true },
    { id: "f2", kind: "boolean", label: "Run the tests", required: false },
    { choices: ["a", "b", "c"], id: "f3", kind: "multi_choice", label: "Targets", required: false },
    { id: "f4", kind: "integer", label: "Retries", max: 5, min: 1, required: false },
    { format: "email", id: "f5", kind: "text", label: "Contact", required: false },
];
const QUESTION: HostQuestionView = { fields: FIELDS, message: "Which **branch** should I use? [x](https://example.com)", requestId: "q1" };

const BRANCH = /Branch name/u;
const RELEASE_DATE = /Release date/u;
const FACTOR = /Factor/u;
const RETRIES = /Retries/u;
const UNTIL = Date.now() + 30 * 60_000;
const OFFLINE = "Your computer is offline. Open Neore on it and try again.";

const setup = (extra: Partial<Parameters<typeof HostQuestionCard>[0]> = {}) => {
    const onAnswer = vi.fn();
    const onDecline = vi.fn();
    const view = render(
        <HostQuestionCard agent="Claude Code" onAnswer={onAnswer} onDecline={onDecline} question={QUESTION} send="idle" until={UNTIL} {...extra} />,
    );

    return { onAnswer, onDecline, view };
};

describe("HostQuestionCard", () => {
    it("names the agent, shows the message as plain text and warns against secrets", () => {
        setup();

        expect(screen.getByText("Claude Code has a question")).toBeTruthy();
        // Markdown and links are never made of the agent's words.
        expect(screen.getByText(QUESTION.message)).toBeTruthy();
        expect(screen.queryByRole("link")).toBeNull();
        expect(screen.getByText("Do not type passwords or keys here. Set them on your computer instead.")).toBeTruthy();
    });

    it("marks what is required and links a field's description to it", () => {
        setup();

        const branch = screen.getByLabelText(BRANCH);

        expect(branch.getAttribute("aria-required")).toBe("true");
        expect(branch.getAttribute("aria-describedby")).toBeTruthy();
        expect(screen.getByText("No spaces")).toBeTruthy();
        expect(branch.getAttribute("aria-describedby")).toContain(screen.getByText("No spaces").id);
    });

    it("shows an inline error for each bad field and puts focus on the first, sending nothing", async () => {
        const user = userEvent.setup();

        const { onAnswer } = setup();

        await user.clear(screen.getByLabelText(RETRIES));
        await user.type(screen.getByLabelText(RETRIES), "9");
        await user.click(screen.getByRole("button", { name: "Send answer" }));

        expect(onAnswer).not.toHaveBeenCalled();
        expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
            "This answer is required.",
            "This answer is required.",
            "That number is out of range.",
        ]);
        expect(screen.getByLabelText(BRANCH).matches(":focus")).toBe(true);
    });

    it("sends the answers as ids and values", async () => {
        const user = userEvent.setup();

        const { onAnswer } = setup();

        await user.clear(screen.getByLabelText(BRANCH));
        await user.type(screen.getByLabelText(BRANCH), "feature/x");
        await user.click(screen.getByLabelText("Safe"));
        await user.click(screen.getByLabelText("Yes"));
        await user.click(screen.getByLabelText("a"));
        await user.click(screen.getByLabelText("c"));
        await user.clear(screen.getByLabelText(RETRIES));
        await user.type(screen.getByLabelText(RETRIES), "3");
        await user.click(screen.getByRole("button", { name: "Send answer" }));

        expect(onAnswer).toHaveBeenCalledWith([
            { id: "f0", value: "feature/x" },
            { id: "f1", value: [1] },
            { id: "f2", value: true },
            { id: "f3", value: [0, 2] },
            { id: "f4", value: 3 },
        ]);
    });

    it("declines without an answer", async () => {
        const user = userEvent.setup();

        const { onDecline } = setup();

        await user.click(screen.getByRole("button", { name: "Decline" }));

        expect(onDecline).toHaveBeenCalledOnce();
    });

    it("keeps what was typed when the question re-renders and when a send fails", async () => {
        const user = userEvent.setup();

        const { view } = setup();

        await user.clear(screen.getByLabelText(BRANCH));
        await user.type(screen.getByLabelText(BRANCH), "feature/x");
        view.rerender(
            <HostQuestionCard
                agent="Claude Code"
                failure={OFFLINE}
                onAnswer={vi.fn()}
                onDecline={vi.fn()}
                question={{
                    ...QUESTION,
                    fields: FIELDS.map((field) => {
                        return { ...field };
                    }),
                }}
                send="idle"
                until={UNTIL}
            />,
        );

        expect((screen.getByLabelText(BRANCH) as HTMLInputElement).value).toBe("feature/x");
        expect(screen.getByText(OFFLINE)).toBeTruthy();
    });

    it("disables everything while sending and once sent", () => {
        const { view } = setup({ send: "sending" });

        expect((screen.getByRole("button", { name: "Send answer" }) as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByLabelText(BRANCH) as HTMLInputElement).disabled).toBe(true);
        expect(screen.getByText("Sending your answer…")).toBeTruthy();

        view.rerender(<HostQuestionCard agent="Claude Code" onAnswer={vi.fn()} onDecline={vi.fn()} question={QUESTION} send="sent" until={UNTIL} />);

        expect(screen.getByText("Answer sent — continuing")).toBeTruthy();
    });

    it("marks a group of radios and each checkbox as wrong until it is answered", async () => {
        const user = userEvent.setup();

        const fields: HostQuestionView["fields"] = [
            { choices: ["Fast", "Safe"], id: "f0", kind: "choice", label: "Speed", required: true },
            { id: "f1", kind: "boolean", label: "Push", required: true },
            { choices: ["a", "b"], id: "f2", kind: "multi_choice", label: "Targets", required: true },
        ];

        render(<HostQuestionCard agent="Claude Code" onAnswer={vi.fn()} onDecline={vi.fn()} question={{ ...QUESTION, fields }} send="idle" until={UNTIL} />);

        const wrong = () => [...screen.getAllByRole("radiogroup"), ...screen.getAllByRole("checkbox")].map((node) => node.getAttribute("aria-invalid"));

        expect(wrong()).toEqual([null, null, null, null]);
        await user.click(screen.getByRole("button", { name: "Send answer" }));
        expect(wrong()).toEqual(["true", "true", "true", "true"]);
        expect(screen.getAllByRole("checkbox")[0]?.getAttribute("aria-describedby")).toBeTruthy();

        await user.click(screen.getByRole("radio", { name: "Safe" }));
        await user.click(screen.getByRole("checkbox", { name: "a" }));
        expect(wrong()).toEqual([null, "true", null, null]);
    });

    it("puts no aria-required or aria-invalid on a plain group, and the card is a group inside a plain list item", async () => {
        const user = userEvent.setup();

        setup();

        await user.click(screen.getByRole("button", { name: "Send answer" }));

        for (const group of screen.getAllByRole("group")) {
            expect(group.hasAttribute("aria-required")).toBe(false);
            expect(group.hasAttribute("aria-invalid")).toBe(false);
        }

        const item = screen.getByRole("listitem");

        expect(item.hasAttribute("role")).toBe(false);
        expect(within(item).getByRole("group", { name: "Claude Code has a question" })).toBeTruthy();
    });

    it("counts down to the end of the wait, warns in its last minutes and says when the time is up", () => {
        vi.useFakeTimers();

        try {
            setup({ until: Date.now() + 6 * 60_000 });
            expect(screen.getByText("Expires in 6:00")).toBeTruthy();
            expect(screen.getByText("More than 5 minutes left to answer.")).toBeTruthy();

            act(() => vi.advanceTimersByTime(61_000));
            expect(screen.getByText("Answer soon: expires in 4:59")).toBeTruthy();
            expect(screen.getByText("Less than 5 minutes left to answer.")).toBeTruthy();

            act(() => vi.advanceTimersByTime(5 * 60_000));
            expect(screen.getByText("The time to answer is up. You can still send, but the agent may have moved on.")).toBeTruthy();
            // The computer decides when it is over: the card stays open until it says so.
            expect((screen.getByRole("button", { name: "Send answer" }) as HTMLButtonElement).disabled).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it("treats a half-typed date as an error, not as unanswered", async () => {
        const user = userEvent.setup();

        const { onAnswer } = setup({
            question: { fields: [{ format: "date", id: "f0", kind: "text", label: "Release date", required: false }], message: "When?", requestId: "q9" },
        });
        const box = screen.getByLabelText(RELEASE_DATE) as HTMLInputElement;

        // A native box with an incomplete date reads "" and reports bad input.
        Object.defineProperty(box, "validity", { configurable: true, value: { badInput: true } });
        await user.click(screen.getByRole("button", { name: "Send answer" }));

        expect(onAnswer).not.toHaveBeenCalled();
        expect(screen.getByRole("alert").textContent).toBe("Enter a date.");

        Object.defineProperty(box, "validity", { configurable: true, value: { badInput: false } });
        await user.clear(box);
        await user.type(box, "2026-12-24");
        await user.click(screen.getByRole("button", { name: "Send answer" }));

        expect(onAnswer).toHaveBeenCalledWith([{ id: "f0", value: "2026-12-24" }]);
    });

    it("reads a decimal comma in German and refuses a dot there", async () => {
        const user = userEvent.setup();

        lingui.locale = "de";

        const { onAnswer } = setup({
            question: { fields: [{ id: "f0", kind: "number", label: "Factor", required: true }], message: "How much?", requestId: "q8" },
        });

        await user.clear(screen.getByLabelText(FACTOR));
        await user.type(screen.getByLabelText(FACTOR), "1.5");
        await user.click(screen.getByRole("button", { name: "Send answer" }));
        expect(onAnswer).not.toHaveBeenCalled();
        expect(screen.getByRole("alert").textContent).toBe("Enter a number.");

        await user.clear(screen.getByLabelText(FACTOR));
        await user.type(screen.getByLabelText(FACTOR), "1,5");
        await user.click(screen.getByRole("button", { name: "Send answer" }));
        expect(onAnswer).toHaveBeenCalledWith([{ id: "f0", value: 1.5 }]);
        lingui.locale = "en";
    });

    it("takes a text box's cap in UTF-16 units, an agent's own max twice as wide (code points)", () => {
        setup({
            question: {
                fields: [
                    { id: "f0", kind: "text", label: "Short", max: 5, required: false },
                    { id: "f1", kind: "text", label: "Plain", required: false },
                ],
                message: "?",
                requestId: "q7",
            },
        });

        expect((screen.getByLabelText("Short") as HTMLInputElement).maxLength).toBe(10);
        expect((screen.getByLabelText("Plain") as HTMLTextAreaElement).maxLength).toBe(4000);
    });
});

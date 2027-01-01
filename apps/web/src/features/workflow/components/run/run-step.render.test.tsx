/** One step of a run: its state, its question, and starting again from it. */

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RunStepRow } from "./run-step";
import RunStep from "./run-step";

const LOADING_RESULT = /Loading the result/u;

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { message: strings.join("") };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ value }: { value: number }) => `${String(value)} tokens`,
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { message: string }) => descriptor.message },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return { Link: ({ children }: { children?: ReactNode }) => <a href="/chat">{children}</a> };
});

vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});

afterEach(cleanup);

const LAST_ROW = /row-999/;

const show = (step: Partial<RunStepRow>, canRepeat = false, onOpen?: () => void) => {
    const onAnswer = vi.fn();
    const onRepeat = vi.fn();

    render(
        <ol>
            <RunStep
                canRepeat={canRepeat}
                isBusy={false}
                label="Research"
                onAnswer={onAnswer}
                onOpen={onOpen}
                onRepeat={onRepeat}
                step={{ nodeId: "a", nodeType: "agent", status: "completed", ...step }}
            />
        </ol>,
    );

    return { onAnswer, onRepeat };
};

const open = () => {
    fireEvent.click(screen.getByRole("button", { expanded: false }));
};

const button = (name: string) => screen.getByRole("button", { name });

describe("a step of a run", () => {
    it.each(["Cancelled", "Completed", "Failed", "Pending", "Queued", "Running", "Skipped", "Waiting"])("shows that it is %s", (label) => {
        show({ status: label === "Queued" ? "ready" : label.toLowerCase() });

        expect(screen.getByText(label)).toBeTruthy();
    });

    it("shows its question without opening it, and sends a choice with the note", async () => {
        const user = userEvent.setup();

        const { onAnswer } = show({ question: { allowText: true, choices: ["Yes", "No"], text: "Send it?" }, status: "waiting" });

        expect(screen.getByText("Send it?")).toBeTruthy();

        await user.clear(screen.getByRole("textbox", { name: "Your answer" }));
        await user.type(screen.getByRole("textbox", { name: "Your answer" }), "after lunch");
        await user.click(button("Yes"));

        expect(onAnswer).toHaveBeenCalledWith({ choice: "Yes", text: "after lunch" });
    });

    it("cuts a large result until it is asked for", async () => {
        const user = userEvent.setup();

        show({ output: { rows: Array.from({ length: 1000 }, (_, index) => `row-${String(index)}`) } });
        open();

        expect(screen.queryByText(LAST_ROW)).toBeNull();
        await user.click(button("Show all"));
        expect(screen.getByText(LAST_ROW)).toBeTruthy();
    });

    it("asks for a result the list left out once it is opened, and says that it is loading", () => {
        const onOpen = vi.fn();

        show({ outputOmitted: true }, false, onOpen);
        expect(onOpen).not.toHaveBeenCalled();

        open();
        expect(onOpen).toHaveBeenCalledOnce();
        expect(screen.getByText(LOADING_RESULT)).toBeTruthy();
    });

    it("lets nobody edit what a branch chose", () => {
        show({ nodeType: "branch", output: "yes" }, true);
        open();

        expect(button("Run again from here")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Edit the result" })).toBeNull();
    });

    it("offers no new run while its own run is open", () => {
        show({ output: "done" });
        open();

        expect(screen.queryByRole("button", { name: "Run again from here" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Edit the result" })).toBeNull();
    });

    it("starts a new run from the step, or from the person's version of its result", async () => {
        const user = userEvent.setup();

        const { onRepeat } = show({ output: { count: 1 } }, true);

        open();
        await user.click(button("Run again from here"));
        expect(onRepeat).toHaveBeenLastCalledWith();

        await user.click(button("Edit the result"));

        const editor = screen.getByRole("textbox", { name: "Your version of the result" });

        await user.clear(editor);
        await user.type(editor, "{{");
        await user.click(button("Go on from here in a new run"));
        expect(screen.getByRole("alert")).toBeTruthy();
        expect(onRepeat).toHaveBeenCalledTimes(1);

        await user.clear(editor);
        await user.type(editor, '{{"count":2}');
        await user.click(button("Go on from here in a new run"));
        expect(onRepeat).toHaveBeenLastCalledWith({ count: 2 });
    });
});

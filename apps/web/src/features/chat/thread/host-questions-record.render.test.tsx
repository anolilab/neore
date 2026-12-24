// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import HostQuestionsRecord from "./host-questions-record";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const RUN_TESTS = /Run the tests/u;
const BRANCH_NAME = /Branch name/u;

describe("HostQuestionsRecord", () => {
    it("shows each question with how it ended, a yes or no worded here, and no control", () => {
        render(
            <HostQuestionsRecord
                questions={[
                    {
                        answers: [
                            { note: "feature/x", question: "Branch name", selected: [] },
                            { question: "Run the tests", selected: [], value: false },
                            { question: "Mode", selected: ["Safe"] },
                        ],
                        message: "Which branch?",
                        requestId: "q1",
                        state: "answered",
                    },
                    { message: "Delete the folder?", requestId: "q2", state: "cancelled" },
                ]}
            />,
        );

        expect(screen.getByText("Answered")).toBeTruthy();
        expect(screen.getByText("Not answered")).toBeTruthy();
        expect(screen.getByText(RUN_TESTS).parentElement?.textContent).toContain("No");
        expect(screen.getByText(BRANCH_NAME).parentElement?.textContent).toContain("feature/x");
        expect(screen.queryByRole("button")).toBeNull();
    });
});

// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import HostQuestionsRecord from "./host-questions-record";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "de", number: (value: number, options: Intl.NumberFormatOptions) => new Intl.NumberFormat("de", options).format(value) },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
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
                            { question: "Ratio", selected: [], value: 1.5 },
                            { question: "Port", selected: [], value: 8080 },
                            { format: "date", note: "2026-12-24", question: "Release date", selected: [] },
                        ],
                        message: "Which branch?",
                        requestId: "q1",
                        state: "answered",
                    },
                    { message: "Delete the folder?", requestId: "q2", state: "cancelled" },
                    { message: "Push it?", requestId: "q3", state: "unrecorded" },
                ]}
            />,
        );

        expect(screen.getByText("Answered")).toBeTruthy();
        expect(screen.getByText("Not answered")).toBeTruthy();
        expect(screen.getByText("No answer recorded")).toBeTruthy();
        expect(screen.getByText("Ratio").parentElement?.textContent).toContain("1,5");
        expect(screen.getByText("Release date").parentElement?.textContent).toContain("24.12.2026");
        expect(screen.getByText("Port").parentElement?.textContent).toContain("8080");
        expect(screen.getByText(RUN_TESTS).parentElement?.textContent).toContain("No");
        expect(screen.getByText(BRANCH_NAME).parentElement?.textContent).toContain("feature/x");
        expect(screen.queryByRole("button")).toBeNull();
    });
});

/**
 * A text over a task's instructions limit (a long chat draft) is never cut: the note says by how much, and the limit helper says
 * when the form must show its error on open.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { exceedsInstructionsLimit, INSTRUCTIONS_MAX } from "../lib/task-board";
import InstructionsLimitNote from "./instructions-limit-note";

// Unit tests do not compile the Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

describe("instructions limit", () => {
    it("says nothing for instructions that fit once trailing whitespace is trimmed", () => {
        const { container } = render(<InstructionsLimitNote instructions={`${"a".repeat(INSTRUCTIONS_MAX)}    `} />);

        expect(container.textContent).toBe("");
    });

    it("says nothing while the instructions fit", () => {
        const { container } = render(<InstructionsLimitNote instructions={"a".repeat(INSTRUCTIONS_MAX)} />);

        expect(container.textContent).toBe("");
    });

    it("names the length and the limit for a draft that is too long, and keeps the whole text", () => {
        const draft = "a".repeat(INSTRUCTIONS_MAX + 5);

        render(<InstructionsLimitNote instructions={draft} />);

        expect(
            screen.getByText(
                `These instructions are ${draft.length} characters long, longer than the ${INSTRUCTIONS_MAX} a task can hold. Shorten them to save the task.`,
            ),
        ).toBeTruthy();
        expect(draft).toHaveLength(INSTRUCTIONS_MAX + 5);
    });

    it("counts the trimmed text, so trailing blank lines do not inflate the length to cut", () => {
        render(<InstructionsLimitNote instructions={`${"a".repeat(INSTRUCTIONS_MAX + 5)}\n\n\n\n`} />);

        expect(
            screen.getByText(
                `These instructions are ${INSTRUCTIONS_MAX + 5} characters long, longer than the ${INSTRUCTIONS_MAX} a task can hold. Shorten them to save the task.`,
            ),
        ).toBeTruthy();
    });

    it("tells the form to show its error on open only for a text over the limit", () => {
        expect(exceedsInstructionsLimit(undefined)).toBe(false);
        expect(exceedsInstructionsLimit("a".repeat(INSTRUCTIONS_MAX))).toBe(false);
        expect(exceedsInstructionsLimit("a".repeat(INSTRUCTIONS_MAX + 1))).toBe(true);
        // Validation trims: a draft that fits once its trailing whitespace is gone is not over the limit.
        expect(exceedsInstructionsLimit(`${"a".repeat(INSTRUCTIONS_MAX)}   \n`)).toBe(false);
    });
});

/**
 * The bounds of a form question are set on both sides: the computer's core decides what it asks and takes (`acp_question.rs`), the backend what it
 * stores and sends. One change must not reach only one side.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { HOST_ANSWER_WAIT_MS } from "./constants";
import {
    QUESTION_DESCRIPTION_MAX,
    QUESTION_LABEL_MAX,
    QUESTION_MAX_CHOICES,
    QUESTION_MAX_FIELDS,
    QUESTION_MESSAGE_MAX,
    QUESTION_REQUEST_ID_MAX,
    QUESTION_TEXT_ANSWER_MAX,
    QUESTION_WAIT_MS,
    waitOf,
} from "./question-limits";

const RUST_FILE = join(import.meta.dirname, "../../../../packages/device-core/src/acp_question.rs");
const rust = readFileSync(RUST_FILE, "utf8");
const constant = (name: string): number => Number(new RegExp(String.raw`pub const ${name}: usize = (\d+);`, "u").exec(rust)?.[1]);

describe("a form question's limits", () => {
    it("are the same numbers in the desktop core and the backend", () => {
        expect(constant("MAX_FIELDS")).toBe(QUESTION_MAX_FIELDS);
        expect(constant("MAX_CHOICES")).toBe(QUESTION_MAX_CHOICES);
        expect(constant("MAX_LABEL_CHARS")).toBe(QUESTION_LABEL_MAX);
        expect(constant("MAX_DESCRIPTION_CHARS")).toBe(QUESTION_DESCRIPTION_MAX);
        expect(constant("MAX_MESSAGE_CHARS")).toBe(QUESTION_MESSAGE_MAX);
        expect(constant("MAX_TEXT_ANSWER_CHARS")).toBe(QUESTION_TEXT_ANSWER_MAX);
        expect(rust).toContain(`const WAIT: Duration = Duration::from_secs(${String(QUESTION_WAIT_MS / 60_000)} * 60);`);
        // What a request may wait is a rule of its own there, and the same time.
        expect(readFileSync(join(RUST_FILE, "../acp_permission.rs"), "utf8")).toContain(
            `const WAIT: Duration = Duration::from_secs(${String(HOST_ANSWER_WAIT_MS / 60_000)} * 60);`,
        );
        expect(rust).toContain(`request.request_id.len() > ${String(QUESTION_REQUEST_ID_MAX)}`);
    });
});

describe("the time left to answer", () => {
    it.each([
        [QUESTION_WAIT_MS, "plenty", "30:00"],
        [5 * 60_000 + 1, "plenty", "5:01"],
        [5 * 60_000, "soon", "5:00"],
        [60_001, "soon", "1:01"],
        [60_000, "last_minute", "1:00"],
        [1, "last_minute", "0:01"],
        [0, "over", "0:00"],
        [-5000, "over", "0:00"],
    ] as const)("with %i ms is %s, shown as %s", (left, step, time) => {
        expect(waitOf(left)).toEqual({ step, time });
    });
});

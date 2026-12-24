/**
 * The bounds of a form question are set on both sides: the computer's core decides what it asks and takes (`acp_question.rs`), the backend what it
 * stores and sends. One change must not reach only one side.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
    QUESTION_DESCRIPTION_MAX,
    QUESTION_LABEL_MAX,
    QUESTION_MAX_CHOICES,
    QUESTION_MAX_FIELDS,
    QUESTION_MESSAGE_MAX,
    QUESTION_REQUEST_ID_MAX,
    QUESTION_TEXT_ANSWER_MAX,
} from "./question-limits";

const RUST_FILE = join(import.meta.dirname, "../../../../packages/device-core/src/acp_question.rs");
const hasRust = existsSync(RUST_FILE);
const rust = hasRust ? readFileSync(RUST_FILE, "utf8") : "";
const constant = (name: string): number => Number(new RegExp(String.raw`pub const ${name}: usize = (\d+);`, "u").exec(rust)?.[1]);

describe("a form question's limits", () => {
    // The core's file arrives with another change: until it exists there is nothing to compare with.
    it.skipIf(!hasRust)("are the same numbers in the desktop core and the backend (skipped while packages/device-core/src/acp_question.rs is missing)", () => {
        expect(constant("MAX_FIELDS")).toBe(QUESTION_MAX_FIELDS);
        expect(constant("MAX_CHOICES")).toBe(QUESTION_MAX_CHOICES);
        expect(constant("MAX_LABEL_CHARS")).toBe(QUESTION_LABEL_MAX);
        expect(constant("MAX_DESCRIPTION_CHARS")).toBe(QUESTION_DESCRIPTION_MAX);
        expect(constant("MAX_MESSAGE_CHARS")).toBe(QUESTION_MESSAGE_MAX);
        expect(constant("MAX_TEXT_ANSWER_CHARS")).toBe(QUESTION_TEXT_ANSWER_MAX);
        expect(rust).toContain(`request.request_id.len() > ${String(QUESTION_REQUEST_ID_MAX)}`);
    });
});

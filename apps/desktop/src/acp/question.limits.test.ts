/**
 * The limits of a form question are held on two sides, here (`question.ts`) and in the core (`packages/device-core/src/acp_question.rs`): a
 * number moved on one side only would make the other refuse what this one posts, so each is read from the Rust source and compared.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { QUESTION_LIMITS, QUESTION_WAIT_MS } from "./question";

const source = readFileSync(new URL("../../../../packages/device-core/src/acp_question.rs", import.meta.url), "utf8");

const rustConstant = (name: string): number => {
    const match = new RegExp(String.raw`const ${name}: usize = ([\d_]+);`, "u").exec(source);

    if (match?.[1] === undefined) {
        throw new Error(`no constant ${name} in acp_question.rs`);
    }

    return Number(match[1].replaceAll("_", ""));
};

describe("the limits of a question", () => {
    it.each([
        ["choices", "MAX_CHOICES"],
        ["description", "MAX_DESCRIPTION_CHARS"],
        ["fields", "MAX_FIELDS"],
        ["label", "MAX_LABEL_CHARS"],
        ["message", "MAX_MESSAGE_CHARS"],
        ["textAnswer", "MAX_TEXT_ANSWER_CHARS"],
    ] as const)("%s is the core's %s", (key, name) => {
        expect(QUESTION_LIMITS[key]).toBe(rustConstant(name));
    });

    it("has the core's wait", () => {
        expect(source).toContain(`const WAIT: Duration = Duration::from_secs(${String(QUESTION_WAIT_MS / 60_000)} * 60);`);
    });

    it("are the numbers both sides were built with", () => {
        expect(QUESTION_LIMITS).toEqual({ choices: 50, description: 500, fields: 10, label: 200, message: 2000, textAnswer: 4000 });
    });
});

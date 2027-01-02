/**
 * Every model request sent for a chat outside a run is one entry of `model-requests.ts`, and every path that marks a chat as going asks it.
 * Reads the sources: a new kind of request, or a new writer of `deletingAt`, fails here until it is on the list.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { modelRequestScopes } from "./model-requests";

const ROOT = path.resolve(import.meta.dirname, "..");
const TEST_OR_FIXTURE = /\.(?:test|fixture)\.ts$/u;
const COMMENT_LINE = /^\s*(?:\/\/|\*|\/\*)/u;
const DISPATCH_SCOPE_DECLARATION = /const \w*DISPATCH_SCOPE = "([a-z-]+)"/gu;
const STRETCHED_DISPATCH_CLAIM = /\b(?:holdClaim|holdKey|putClaimResult|swapClaimResult|claimLease)\([^;]*DISPATCH_SCOPE/u;
const DEADLINE_WRITE_ON_THREADS = /patch\("threads", [^;]*\{ deletingAt: (?!undefined)/u;
const ASKS_THE_QUESTION = /modelRequestInFlight|refuseWhileModelRequestInFlight/u;
const byText = (a: string, b: string): number => a.localeCompare(b);

const sources = (directory = ROOT): { file: string; text: string }[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            return ["_generated", "node_modules"].includes(entry.name) ? [] : sources(full);
        }

        return entry.name.endsWith(".ts") && !TEST_OR_FIXTURE.test(entry.name) ? [{ file: path.relative(ROOT, full), text: readFileSync(full, "utf8") }] : [];
    });

const code = (text: string): string =>
    text
        .split("\n")
        .filter((line) => !COMMENT_LINE.test(line))
        .join("\n");

/** A claim scope named `…_DISPATCH_SCOPE` that is not a model request: a sub-agent worker's dispatch, which sends no chat text to a model. */
const NOT_A_MODEL_REQUEST = new Set(["worker-dispatch"]);

describe("the model requests a chat is asked about", () => {
    it("lists every dispatch claim scope", () => {
        const declared = sources().flatMap(({ text }) => [...code(text).matchAll(DISPATCH_SCOPE_DECLARATION)].map((match) => match[1]!));

        expect(declared.length).toBeGreaterThanOrEqual(modelRequestScopes().length);
        expect(declared.filter((scope) => !NOT_A_MODEL_REQUEST.has(scope)).toSorted(byText)).toEqual(modelRequestScopes().toSorted(byText));
    });

    it("never stretches a dispatch claim, so one that died frees the chat by itself", () => {
        const stretched = sources().filter(({ text }) => STRETCHED_DISPATCH_CLAIM.test(code(text)));

        expect(stretched.map(({ file }) => file)).toEqual([]);
    });

    it("is asked by every writer of `deletingAt`", () => {
        const writers = sources()
            .filter(({ text }) => DEADLINE_WRITE_ON_THREADS.test(code(text)))
            .map(({ file, text }) => [file, ASKS_THE_QUESTION.test(text)]);

        // The cascade marks every chat of an erased account at once and asks nothing: the walk that deletes the messages asks, and only
        // the mark stops a request from beginning (`agent/users.ts`).
        expect(writers.toSorted((a, b) => byText(String(a[0]), String(b[0])))).toEqual([
            ["agent/threads.ts", true],
            ["agent/users.ts", true],
            ["chat/functions.ts", true],
            ["gdpr/steps/deletion-steps.ts", false],
        ]);
    });
});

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
const SCOPE_DECLARATION = /const (\w*_SCOPE) = "([a-z-]+)"/u;
const DEADLINE_WRITE_ON_THREADS = /patch\("threads", [^;]*\{ deletingAt: (?!undefined)/u;
const ASKS_THE_QUESTION = /modelRequestInFlight|refuseWhileModelRequestInFlight/u;
const CANCELS_WHAT_IT_DOES_NOT_WAIT_FOR = /cancelModelRequests/u;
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

/**
 * The claim scopes of model requests, by the constant that names them: one named `…_DISPATCH_SCOPE`, or one whose doc comment carries
 * `model-request-scope` in a comment above it (a fold's or a hand-over's claim, whose names say what the claim is for, not that it is a dispatch).
 */
const declaredScopes = (): { name: string; scope: string }[] =>
    sources().flatMap(({ text }) => {
        const lines = text.split("\n");

        return lines.flatMap((line, index) => {
            const match = SCOPE_DECLARATION.exec(line);
            const tagged = lines.slice(Math.max(0, index - 6), index).some((above) => above.includes("model-request-scope"));

            return match && (match[1]!.endsWith("DISPATCH_SCOPE") || tagged) && !COMMENT_LINE.test(line) ? [{ name: match[1]!, scope: match[2]! }] : [];
        });
    });

describe("the model requests a chat is asked about", () => {
    it("lists every dispatch claim scope", () => {
        const declared = declaredScopes().map(({ scope }) => scope);

        expect(declared.length).toBeGreaterThanOrEqual(modelRequestScopes().length);
        expect(declared.filter((scope) => !NOT_A_MODEL_REQUEST.has(scope)).toSorted(byText)).toEqual(modelRequestScopes().toSorted(byText));
    });

    it("knows the scopes that are not named as dispatches: a fold's and a hand-over's claim", () => {
        expect(modelRequestScopes()).toEqual(expect.arrayContaining(["thread-fold", "switch-summary"]));
        expect(declaredScopes().map(({ scope }) => scope)).toEqual(expect.arrayContaining(["thread-fold", "switch-summary"]));
        // The claim on one cut lives half an hour and is no request in flight.
        expect(modelRequestScopes()).not.toContain("thread-cut");
    });

    it("never stretches a dispatch claim, so one that died frees the chat by itself", () => {
        const names = declaredScopes().map(({ name }) => name);
        const stretches = new RegExp(String.raw`\b(?:holdClaim|holdKey|putClaimResult|swapClaimResult|claimLease)\([^;]*(?:${names.join("|")})`, "u");
        const stretched = sources().filter(({ text }) => stretches.test(code(text)));

        expect(stretched.map(({ file }) => file)).toEqual([]);
    });

    it("is asked by every writer of `deletingAt`", () => {
        const writers = sources()
            .filter(({ text }) => DEADLINE_WRITE_ON_THREADS.test(code(text)))
            .map(({ file, text }) => [file, ASKS_THE_QUESTION.test(text), CANCELS_WHAT_IT_DOES_NOT_WAIT_FOR.test(text)]);

        // The cascade marks every chat of an erased account at once and asks nothing: the walk that deletes the messages asks, and only
        // the mark stops a request from beginning (`agent/users.ts`).
        expect(writers.toSorted((a, b) => byText(String(a[0]), String(b[0])))).toEqual([
            ["agent/threads.ts", true, true],
            ["agent/users.ts", true, true],
            // A bulk delete only asks, to name the chats it leaves out: each chat's own delete (`agent/threads.ts`) cancels.
            ["chat/functions.ts", true, false],
            ["gdpr/steps/deletion-steps.ts", false, false],
        ]);
    });
});

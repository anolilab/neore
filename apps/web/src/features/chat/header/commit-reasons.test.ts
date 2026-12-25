import { readFileSync } from "node:fs";
import path from "node:path";

import type { I18n } from "@lingui/core";
import { describe, expect, it, vi } from "vitest";

import { commitReasonText, pullRequestMessageText } from "./commit-reasons";

// The unit-test transform does not compile Lingui macros: a message keeps its text as its id.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (first: TemplateStringsArray | { message: string }, ...values: unknown[]) => {
            return { id: "message" in first ? first.message : String.raw({ raw: first }, ...values) };
        },
    };
});

const PLACEHOLDER = /\{(\w+)\}/gu;

const i18n = {
    _: ({ id = "", values = {} }: { id?: string; values?: Record<string, string> }) =>
        `translated: ${id.replaceAll(PLACEHOLDER, (_whole, name: string) => values[name] ?? "")}`,
} as unknown as Pick<I18n, "_">;

const PULL_REQUEST = { requestNoun: "pull request", requestNouns: "pull requests" };

describe(commitReasonText, () => {
    it("translates a phrase the backend can send", () => {
        expect(commitReasonText(i18n, "This is the default branch; start a branch for this work first.")).toBe(
            "translated: This is the default branch; start a branch for this work first.",
        );
        expect(commitReasonText(i18n, "The computer did not answer.")).toBe("translated: The computer did not answer.");
    });

    it("shows a phrase it does not know as it came", () => {
        expect(commitReasonText(i18n, "Something new.")).toBe("Something new.");
    });
});

describe("the phrases the backend sends", () => {
    it("are all translated here", () => {
        const source = readFileSync(path.resolve(import.meta.dirname, "../../../../../../backend/lunora/acp/lib/commit-input.ts"), "utf8");
        const block = source.slice(source.indexOf("export const COMMIT_REASONS"), source.indexOf("]);", source.indexOf("export const COMMIT_REASONS")));
        const literals = [...block.matchAll(/^ +"(.*)",$/gmu)].map((match) => match[1] ?? "");
        const named = [...source.matchAll(/export const COMMIT_\w+_REASON = "(.*)";/gu)].map((match) => match[1] ?? "");

        expect(literals.length + named.length).toBeGreaterThan(30);

        for (const phrase of [...literals, ...named]) {
            const shown = `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)}.`;

            expect(commitReasonText(i18n, shown), shown).toBe(`translated: ${shown}`);
        }
    });
});

describe(pullRequestMessageText, () => {
    it("translates the messages the backend answers with, and shows a host's own words as they came", () => {
        expect(pullRequestMessageText(i18n, "A pull request needs a title.", PULL_REQUEST)).toBe("translated: A pull request needs a title.");
        expect(pullRequestMessageText(i18n, "Validation Failed: a pull request already exists", PULL_REQUEST)).toBe(
            "Validation Failed: a pull request already exists",
        );
    });

    it("uses the word the person chose", () => {
        expect(pullRequestMessageText(i18n, "A pull request needs a title.", { requestNoun: "merge request", requestNouns: "merge requests" })).toBe(
            "translated: A merge request needs a title.",
        );
    });

    it("knows every fixed message the backend has", () => {
        const backend = ["commit.ts", "lib/commit-pr.ts"]
            .map((file) => readFileSync(path.resolve(import.meta.dirname, `../../../../../../backend/lunora/acp/${file}`), "utf8"))
            .join("\n");
        const messages = [
            ...backend.matchAll(
                /(?:error: |: )"((?:[^"\\]|\\.)*The branch is pushed\.|A pull request needs a title\.|That commit is not one a pull request can be opened for from here\.)"/gu,
            ),
        ].map((match) => match[1] ?? "");

        expect(messages.length).toBeGreaterThanOrEqual(4);

        for (const message of messages) {
            expect(pullRequestMessageText(i18n, message, PULL_REQUEST), message).toBe(`translated: ${message}`);
        }
    });
});

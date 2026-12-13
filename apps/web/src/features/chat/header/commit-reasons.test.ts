import { readFileSync } from "node:fs";
import path from "node:path";

import type { I18n } from "@lingui/core";
import { describe, expect, it, vi } from "vitest";

import { commitReasonText, pullRequestMessageText } from "./commit-reasons";

// The unit-test transform does not compile Lingui macros: a message keeps its text as its id.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
    };
});

const i18n = { _: (descriptor: { id?: string }) => `translated: ${descriptor.id ?? ""}` } as unknown as Pick<I18n, "_">;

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
        expect(pullRequestMessageText(i18n, "A pull request needs a title.")).toBe("translated: A pull request needs a title.");
        expect(pullRequestMessageText(i18n, "Validation Failed: a pull request already exists")).toBe("Validation Failed: a pull request already exists");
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

        expect(messages.length).toBeGreaterThanOrEqual(6);

        for (const message of messages) {
            expect(pullRequestMessageText(i18n, message), message).toBe(`translated: ${message}`);
        }
    });
});

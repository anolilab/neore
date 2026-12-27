import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { COMMIT_PHRASES, commitPhraseText, PULL_REQUEST_PHRASES } from "./reasons";
import { hostCommitText, refusalTextOf } from "./text";

const LANGUAGES = ["de", "es", "fr", "it", "ja", "pl", "pt", "zh"] as const;
const SLOT = /\{\w+\}/gu;

/** Every string of an object, with the path to it. */
interface Words {
    [key: string]: string | Words;
}

const stringsOf = (value: string | Words, at = ""): [string, string][] => {
    if (typeof value === "string") {
        return [[at, value]];
    }

    return Object.entries(value).flatMap(([key, inner]) => stringsOf(inner, at === "" ? key : `${at}.${key}`));
};

const byText = (left: string, right: string): number => left.localeCompare(right);

const slotsOf = (text: string): string[] =>
    text
        .matchAll(SLOT)
        .map((match) => match[0])
        .toArray()
        .toSorted(byText);

describe(hostCommitText, () => {
    const english = stringsOf(hostCommitText("en"));

    it("has every word in every language, with the same blanks to fill, and none left in English", () => {
        for (const language of LANGUAGES) {
            const words = stringsOf(hostCommitText(language));

            expect(words.map(([key]) => key), language).toStrictEqual(english.map(([key]) => key));

            for (const [index, [key, value]] of words.entries()) {
                expect(value, `${language} ${key}`).not.toBe("");
                expect(slotsOf(value), `${language} ${key}`).toStrictEqual(slotsOf(english[index]?.[1] ?? ""));
            }
        }
    });

    it("says what each refusal means, in the phone's languages, with the words of a refused send for the shared ones", () => {
        for (const locale of ["en", ...LANGUAGES]) {
            const refusals = refusalTextOf(locale);

            expect(Object.values(refusals).every((words) => words !== ""), locale).toBe(true);
        }

        expect(refusalTextOf("en").offline).toBe("Your computer is offline. Open Neore on it and try again.");
        expect(refusalTextOf("de").running).toBe("Der Agent arbeitet noch an der letzten Nachricht.");
        // A commit is not a send: its busy, move and rate-limit words say so.
        expect(refusalTextOf("en").busy).toContain("A commit of this chat is already open");
        expect(refusalTextOf("en").moving).toContain("commit");
        expect(refusalTextOf("en").rate_limited).toContain("commits");
        expect(refusalTextOf("en").unpaired).toBe("That computer is no longer paired.");
    });

    it("falls back to English for a language it has none for", () => {
        expect(hostCommitText("sv").commitAndPush).toBe("Commit and push");
        expect(hostCommitText("de-AT").commitAndPush).toBe("Committen und pushen");
    });
});

describe(commitPhraseText, () => {
    it("translates every phrase the backend can send, in every language", () => {
        for (const language of LANGUAGES) {
            for (const phrase of [...COMMIT_PHRASES, ...PULL_REQUEST_PHRASES]) {
                const shown = commitPhraseText(phrase, language);

                expect(shown, `${language}: ${phrase}`).not.toBe("");
                expect(shown, `${language}: ${phrase}`).not.toBe(phrase);
            }
        }
    });

    it("shows the English phrase in English, and one it does not know as it came", () => {
        expect(commitPhraseText("The computer did not answer.", "en")).toBe("The computer did not answer.");
        expect(commitPhraseText("Something new.", "de")).toBe("Something new.");
        expect(commitPhraseText("Validation Failed: a pull request already exists", "fr")).toBe("Validation Failed: a pull request already exists");
        expect(commitPhraseText("constructor", "de")).toBe("constructor");
    });
});

describe("the phrases the backend sends", () => {
    it("are all in the list the phone translates", () => {
        const source = readFileSync(path.resolve(import.meta.dirname, "../../../../../backend/lunora/acp/lib/commit-input.ts"), "utf8");
        const block = source.slice(source.indexOf("export const COMMIT_REASONS"), source.indexOf("]);", source.indexOf("export const COMMIT_REASONS")));
        const literals = block
            .matchAll(/^ +"(.*)",$/gmu)
            .map((match) => match[1] ?? "")
            .toArray();
        const named = source
            .matchAll(/export const COMMIT_\w+_REASON = "(.*)";/gu)
            .map((match) => match[1] ?? "")
            .toArray();
        const shownOf = (phrase: string) => `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)}.`;

        expect(literals.length + named.length).toBeGreaterThan(30);

        for (const phrase of [...literals, ...named]) {
            expect(COMMIT_PHRASES, shownOf(phrase)).toContain(shownOf(phrase));
        }

        // The two the backend words outside that list.
        expect(COMMIT_PHRASES).toContain("The computer could not commit and push.");
        expect(COMMIT_PHRASES).toContain("The computer did not answer.");
    });

    it("are the messages the pull request action answers with", () => {
        const source = readFileSync(path.resolve(import.meta.dirname, "../../../../../backend/lunora/acp/commit.ts"), "utf8");
        const answered = source
            .matchAll(/return \{ error: "(.*)" \};/gu)
            .map((match) => match[1] ?? "")
            .toArray();

        expect(answered.toSorted(byText)).toStrictEqual([...PULL_REQUEST_PHRASES].toSorted(byText));
    });
});

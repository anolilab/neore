import { readFileSync } from "node:fs";
import path from "node:path";

import type { I18n } from "@lingui/core";
import { describe, expect, it, vi } from "vitest";

import { TRANSLATED_WORKTREE_PHRASES, worktreeReasonText, WORKTREES_OFF_REASON } from "./worktree-reasons";

// The unit-test transform does not compile Lingui macros: a message keeps its text as its id.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
    };
});

const i18n = { _: (descriptor: { id?: string }) => `translated: ${descriptor.id ?? ""}` } as unknown as Pick<I18n, "_">;

const backend = readFileSync(path.resolve(import.meta.dirname, "../../../../../../backend/lunora/acp/lib/worktree.ts"), "utf8");

/** The phrases the backend can keep: the literals of `WORKTREE_REASONS` and the two it names by constant. */
const backendPhrases = (): string[] => {
    const start = backend.indexOf("export const WORKTREE_REASONS");
    const block = backend.slice(start, backend.indexOf("]);", start));
    const literals = [...block.matchAll(/^ +"(.*)",$/gmu)].map((match) => match[1] ?? "");
    const named = [...backend.matchAll(/export const WORKTREE_(?:NOT_USED|OTHER)_REASON =\s*"(.*)";/gu)].map((match) => match[1] ?? "");

    return [...literals, ...named];
};

describe(worktreeReasonText, () => {
    it("translates a phrase the backend can keep", () => {
        expect(worktreeReasonText(i18n, "git is not installed on this computer")).toBe("translated: Git is not installed on this computer.");
        expect(worktreeReasonText(i18n, WORKTREES_OFF_REASON)).toBe("translated: Worktrees are off for that folder.");
    });

    it("says the generic sentence for a phrase it does not know, or for none, never the text it was given", () => {
        expect(worktreeReasonText(i18n, "/home/me/secret failed")).toBe("translated: The worktree could not be made.");
        expect(worktreeReasonText(i18n, undefined)).toBe("translated: The worktree could not be made.");
    });
});

describe("the phrases the backend keeps", () => {
    it("are exactly the phrases translated here", () => {
        const phrases = backendPhrases();

        expect(phrases.length).toBeGreaterThan(25);
        expect([...TRANSLATED_WORKTREE_PHRASES].toSorted((a, b) => a.localeCompare(b))).toEqual([...phrases].toSorted((a, b) => a.localeCompare(b)));
    });
});

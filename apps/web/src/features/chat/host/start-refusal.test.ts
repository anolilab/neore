import { readFileSync } from "node:fs";
import path from "node:path";

import type { I18n } from "@lingui/core";
import { describe, expect, it, vi } from "vitest";

import { startRefusalText, WORDED_START_CODES, WORKTREE_UNAVAILABLE_CODE } from "./start-refusal";

// The unit-test transform does not compile Lingui macros: a message keeps its text as its id.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
    };
});

const i18n = { _: (descriptor: { id?: string }) => `translated: ${descriptor.id ?? ""}` } as unknown as Pick<I18n, "_">;

const backendFile = (file: string): string => readFileSync(path.resolve(import.meta.dirname, `../../../../../../backend/lunora/acp/${file}`), "utf8");

describe(startRefusalText, () => {
    it("words the worktree refusal through the catalog, not as the backend's English sentence", () => {
        const error = Object.assign(new Error("That computer cannot run this thread in its own worktree. Something else."), {
            data: { code: WORKTREE_UNAVAILABLE_CODE },
        });

        expect(startRefusalText(error, i18n)).toBe(
            "translated: That computer cannot run this chat in its own worktree. Update the Neore app on it, or start the chat from a computer that can.",
        );
    });

    it("keeps any other refusal as the backend worded it, and has a sentence for an error with no words", () => {
        expect(startRefusalText(new Error("That computer is not online."), i18n)).toBe("That computer is not online.");
        expect(startRefusalText({}, i18n)).toBe("translated: The agent could not be started on that computer.");
        expect(startRefusalText(undefined, i18n)).toBe("translated: The agent could not be started on that computer.");
    });
});

describe("the error codes this app matches", () => {
    it("are the ones the backend throws", () => {
        expect(backendFile("lib/worktree.ts")).toContain(`export const WORKTREE_UNAVAILABLE_CODE = "${WORKTREE_UNAVAILABLE_CODE}";`);
        expect(backendFile("worktree-option.ts")).toContain('export const WORKTREE_OPTION_FULL = "WORKTREE_OPTION_FULL";');
    });
});

describe("the refusals of a start", () => {
    it("all have words here, and no code is worded that the backend does not throw", () => {
        const source = backendFile("lib/start.ts");
        const thrown = [...new Set(Array.from(source.matchAll(/"(HOST_START_[A-Z_]+)"/gu), (match) => match[1] as string))];

        expect(thrown.length).toBeGreaterThan(5);
        expect(new Set(WORDED_START_CODES.filter((code) => code.startsWith("HOST_START_")))).toStrictEqual(new Set(thrown));
    });
});

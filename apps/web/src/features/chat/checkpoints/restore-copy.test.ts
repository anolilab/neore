/**
 * The words of the restore dialog: each phrase and reason the backend can answer has its own line, git's text never appears,
 * and nothing says the agent forgot the later turns (a restore is files only; the agent keeps its memory).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { EndPhrase, StartReason } from "./restore-plan";

// Unit tests do not compile the Lingui macros: the template tag joins its parts, `msg` keeps its text, and `plural` picks the form by hand.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values), message: String.raw({ raw: strings }, ...values) };
        },
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)),
    };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { message?: string }) => descriptor.message },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

const { default: useRestoreCopy } = await import("./restore-copy");

const END_PHRASES: EndPhrase[] = [
    "checkpoint_gone",
    "failed",
    "folder_changed",
    "git_missing",
    "interrupted",
    "no_answer",
    "not_enabled",
    "outside_folder",
    "partly_restored",
    "restored",
    "session_running",
    "too_many",
];

const START_REASONS: StartReason[] = ["busy", "ended", "expired", "invalid", "moved", "no_checkpoint", "not_recorded", "offline", "outdated", "unpaired"];

const SOURCE_FILE = /\.tsx?$/u;

const FORGOT = /forg(?:ot|et)/iu;

const copy = () => renderHook(() => useRestoreCopy()).result.current;

describe("restore copy", () => {
    it("words every end phrase and every start reason, each in its own line", () => {
        const words = copy();
        const phrases = END_PHRASES.map((phrase) => words.endPhrase(phrase));
        const reasons = START_REASONS.map((reason) => words.startReason(reason));

        expect(new Set(phrases).size).toBe(END_PHRASES.length);
        expect(new Set(reasons).size).toBe(START_REASONS.length);
        expect([...phrases, ...reasons].every((line) => line.trim().length > 0)).toBe(true);
    });

    it("sends an interrupted restore to the computer", () => {
        expect(copy().endPhrase("interrupted")).toContain("Finish this on your computer");
    });

    it("tells the person once that the agent keeps its memory, and that a restore is files only", () => {
        const words = copy();

        expect(words.agentMemory).toContain("still remembers");
        expect(words.filesOnly).toContain("Commands the agent ran are not undone");
        expect(words.filesOnly).toContain("a commit the agent made stays");
    });

    it("never says the agent forgot anything", () => {
        const words = copy();
        const lines = [
            ...END_PHRASES.map((phrase) => words.endPhrase(phrase)),
            ...START_REASONS.map((reason) => words.startReason(reason)),
            words.agentMemory,
            words.filesOnly,
            words.listUnavailable,
            words.resultUnavailable,
            words.edited,
            words.conflict,
            words.op("delete"),
            words.op("recreate"),
            words.op("restore"),
        ];

        expect(lines.filter((line) => FORGOT.test(line))).toEqual([]);
    });

    it("keeps the word out of every source file of the feature, so a new string cannot bring it back", () => {
        const directory = import.meta.dirname;
        const sources = readdirSync(directory).filter((name) => SOURCE_FILE.test(name) && !name.includes(".test."));

        expect(sources.length).toBeGreaterThan(3);

        for (const name of sources) {
            const source = readFileSync(join(directory, name), "utf8");

            expect(FORGOT.test(source), name).toBe(false);
        }
    });

    it("says the counts of a restore, and leaves skipped out when none were", () => {
        const words = copy();

        expect(words.counts({ restored: 1, skipped: 0 })).toBe("1 file restored");
        expect(words.counts({ restored: 4, skipped: 0 })).toBe("4 files restored");
        expect(words.counts({ restored: 3, skipped: 1 })).toBe("3 files restored, 1 file skipped");
    });
});

/**
 * The fixed words that say why a message nobody typed was refused, or its turn cut. Three programs use them and none can import another's list: the core signs
 * some, this app posts all of them, and the backend stores and words each. One that is spelled differently in one place would read there as no refusal at all.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { NOT_SENT } from "./host-events";
import { ORIGIN_REFUSALS, originRefusalOf, ORIGINS, SOURCE_WORDS } from "./origin-prompts";

const REPOSITORY = path.resolve(import.meta.dirname, "../../../..");
const read = (file: string): string => readFileSync(path.join(REPOSITORY, file), "utf8");
const wordsOf = (text: string, pattern: RegExp): string[] => Array.from(text.matchAll(pattern), ([, word]) => word ?? "");

const alphabetical = (left: string, right: string): number => left.localeCompare(right);

/** `acp_call.rs` holds the words of other refusals too; every one of `unattended.rs` is of these. */
const CALL_WORDS = /pub const (?:ALREADY_SENT|KEY_[A-Z_]+|NOT_RECORDED): &str = "([a-z_]+)";/gu;
const UNATTENDED_WORDS = /pub const [A-Z_]+: &str = "([a-z_]+)";/gu;
const BACKEND_UNION = /export const vOriginRefusal = v\.union\((.*?)\n\);/su;
const LITERAL = /v\.literal\("([a-z_]+)"\)/gu;

describe("the words of a refused message nobody typed", () => {
    it("holds every word the core signs", () => {
        const words = [
            ...wordsOf(read("packages/device-core/src/acp_call.rs"), CALL_WORDS),
            ...wordsOf(read("packages/device-core/src/unattended.rs"), UNATTENDED_WORDS),
        ];

        expect(words).toStrictEqual([
            "key_starts_off",
            "key_starts_not_here",
            "not_recorded",
            "already_sent",
            "unattended_off",
            "unattended_not_here",
            "unattended_late",
            "unattended_day_full",
            "unattended_others_full",
        ]);
        expect(words.map((word) => originRefusalOf(word))).toStrictEqual(words);
    });

    it("are those the backend knows, beside the three it says itself", () => {
        const [, union = ""] = BACKEND_UNION.exec(read("backend/lunora/acp/validators.ts")) ?? [];

        expect(wordsOf(union, LITERAL).toSorted(alphabetical)).toStrictEqual(
            [...ORIGIN_REFUSALS, "key_revoked", "unattended_called_off", "unattended_outdated"].toSorted(alphabetical),
        );
    });

    it("says that a message never went out in the word the backend reads", () => {
        expect(read("backend/lunora/acp/lib/host-stop.ts")).toContain(`export const NOT_SENT = "${NOT_SENT}";`);
    });
});

/** The values of an enum of the core, as they are signed: `snake_case`. */
const valuesOf = (name: string): string[] => {
    const [, body = ""] = new RegExp(String.raw`pub enum ${name} \{(.*?)\n\}`, "su").exec(read("packages/device-core/src/envelope.rs")) ?? [];

    return wordsOf(body, /^ {4}([A-Z][A-Za-z]+),$/gmu).map((variant) => variant.replaceAll(/(?<=[a-z])(?=[A-Z])/gu, "_").toLowerCase());
};

describe("what can send a prompt nobody typed", () => {
    it("is what the core reads", () => {
        expect(valuesOf("OriginKind").toSorted(alphabetical)).toStrictEqual(Object.keys(ORIGINS).toSorted(alphabetical));
        expect(valuesOf("RunSource").toSorted(alphabetical)).toStrictEqual(Object.keys(SOURCE_WORDS).toSorted(alphabetical));
    });
});

describe("how many runs may start in a day", () => {
    it("is told to the person as the core counts it", () => {
        const [most] = wordsOf(read("packages/device-core/src/unattended/runs.rs"), /pub const MAX_A_DAY: usize = (\d+);/gu);

        expect(read("apps/desktop/src/device/window/device.html").replaceAll(/\s+/gu, " ")).toContain(`at most ${String(most)} times in 24 hours`);
    });
});

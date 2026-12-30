/**
 * The fixed words that say why a message nobody typed was refused, or its turn cut. Three programs use them and none can import another's list: the core signs
 * some, this app posts all of them, and the backend stores and words each. One that is spelled differently in one place would read there as no refusal at all.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { NOT_SENT } from "./host-events";
import { ORIGIN_REFUSALS, originRefusalOf } from "./origin-prompts";

const REPOSITORY = path.resolve(import.meta.dirname, "../../../..");
const read = (file: string): string => readFileSync(path.join(REPOSITORY, file), "utf8");
const wordsOf = (text: string, pattern: RegExp): string[] => Array.from(text.matchAll(pattern), ([, word]) => word ?? "");

const alphabetical = (left: string, right: string): number => left.localeCompare(right);

const CORE_WORDS = /pub const (?:DAY_FULL|KEY_[A-Z_]+|LATE|NOT_HERE|NOT_RECORDED|OFF): &str = "([a-z_]+)";/gu;
const BACKEND_UNION = /export const vOriginRefusal = v\.union\((.*?)\n\);/su;
const LITERAL = /v\.literal\("([a-z_]+)"\)/gu;

describe("the words of a refused message nobody typed", () => {
    it("holds every word the core signs", () => {
        const words = ["acp_call.rs", "unattended.rs"].flatMap((file) => wordsOf(read(`packages/device-core/src/${file}`), CORE_WORDS));

        expect(words).toStrictEqual(["key_starts_off", "key_starts_not_here", "not_recorded", "unattended_off", "unattended_not_here", "unattended_late", "unattended_day_full"]);
        expect(words.map((word) => originRefusalOf(word))).toStrictEqual(words);
    });

    it("are those the backend knows, beside the one it says itself", () => {
        const [, union = ""] = BACKEND_UNION.exec(read("backend/lunora/acp/validators.ts")) ?? [];

        expect(wordsOf(union, LITERAL).toSorted(alphabetical)).toStrictEqual([...ORIGIN_REFUSALS, "key_revoked"].toSorted(alphabetical));
    });

    it("says that a message never went out in the word the backend reads", () => {
        expect(read("backend/lunora/acp/lib/host-stop.ts")).toContain(`export const NOT_SENT = "${NOT_SENT}";`);
    });
});

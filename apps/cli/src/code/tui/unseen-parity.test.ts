import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { reveal } from "./text";

const SHARED = JSON.parse(readFileSync(new URL("../../../../../packages/device-core/tests/common/unseen_text.json", import.meta.url), "utf8")) as {
    hidden: [number, number][];
};

describe("what the full-screen question spells out", () => {
    it("takes in every character the other approval cards spell out, a lone one between two letters", () => {
        const missed: string[] = [];

        for (const [low, high] of SHARED.hidden) {
            for (let code = low; code <= high; code += 1) {
                if (reveal(`a${String.fromCodePoint(code)}b`).hidden === 0) {
                    missed.push(`U+${code.toString(16).toUpperCase()}`);
                }
            }
        }

        expect(missed).toStrictEqual([]);
    });
});

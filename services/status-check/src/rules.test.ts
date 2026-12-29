import { describe, expect, it } from "vitest";

import type { Part, Reading } from "./rules";
import { advance, newPart, publicStatus } from "./rules";

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 30, 12);
const at = (minute: number): number => START + minute * MINUTE;

const READINGS: Record<string, Reading | undefined> = { "-": undefined, d: "down", s: "slow", w: "works" };

/** One reading a minute: `w`orks, `s`low, `d`own, `-` for a minute the checker itself failed. */
const run = (readings: string): Part => {
    let part = newPart("site");

    for (const [minute, letter] of [...readings].entries()) {
        part = advance(part, READINGS[letter], at(minute));
    }

    return part;
};

describe("a part", () => {
    it.each([
        ["says nothing before three checks", "ww", "unknown"],
        ["works after three good checks", "www", "works"],
        ["does not change after two failed minutes", "wwwdd", "works"],
        ["is down after three in a row", "wwwddd", "down"],
        ["is not down when a good minute lies between", "wwwddwdd", "works"],
        ["stays down after two good minutes", "wwwdddww", "down"],
        ["works again after three", "wwwdddwww", "works"],
        ["is slow, not down, when it answers late", "wwwsss", "slow"],
        ["is slow when no minute was good and not all failed", "wwwdsd", "slow"],
        ["is slow when it answers again, but late", "wwwdddsss", "slow"],
        ["forgives one minute without a check", "wwwd-dd", "down"],
        ["starts to count again after a gap", "wwwdd----d", "works"],
        ["keeps its state while the checker fails", "wwwddd-----", "down"],
    ])("%s", (_name, readings, state) => {
        expect(run(readings).state).toBe(state);
    });

    it("began to be down with the first of the three", () => {
        expect(run("wwwddddd").since).toBe(at(3));
    });
});

describe("the public answer", () => {
    it("says unknown when the last check is older than ten minutes", () => {
        const part = run("www");
        const stateAt = (minute: number): string | undefined => publicStatus([part], [], at(minute)).parts[0]?.state;

        expect(stateAt(12)).toBe("works");
        expect(stateAt(13)).toBe("unknown");
        expect(publicStatus([], [], START)).toMatchObject({
            checkedAt: null,
            parts: Array.from({ length: 6 }, () => {
                return { days: [], state: "unknown" };
            }),
        });
    });
});

import { describe, expect, it } from "vitest";

import { Turn } from "./turn";

const SECRET = "sk-secret-value-123";
const mask = (text: string): string => text.split(SECRET).join("***");

describe("a turn's text", () => {
    it("is cut at the limit and says so", () => {
        const turn = new Turn("hi");

        turn.append("text", "a".repeat(300_000));

        expect(turn.toState().text).toHaveLength(256_000);
        expect(turn.toState().truncated).toBe(true);
    });

    it("takes no line of the app's own once the cap closed it, also where what is shown ends below the limit", () => {
        const turn = new Turn("hi", mask, undefined, undefined, false, SECRET.length);

        turn.append("text", "a".repeat(256_001));

        const { text } = turn.toState();

        expect(text.length).toBeLessThan(256_000 - 5);
        expect(turn.appendWhole("note")).toBe(false);
        expect(turn.toState().text).toBe(text);
    });

    it("masks a value that straddles the cut instead of keeping its first half", () => {
        const turn = new Turn("hi", mask);

        turn.append("text", "a".repeat(255_990));
        turn.append("text", `${SECRET} and more`);

        const { text } = turn.toState();

        expect(text).not.toContain("sk-secret");
        expect(text).toContain("***");
    });
});

describe("a turn's text cut at the limit while a value is still arriving", () => {
    const LIMIT = 256_000;
    const turnFor = () => new Turn("hi", mask, undefined, undefined, false, SECRET.length);
    /** The prefixes of the value (three characters or more) that the shown text ends in or holds. */
    const leaked = (text: string): string[] => Array.from({ length: SECRET.length - 2 }, (_, index) => SECRET.slice(0, index + 3)).filter((start) => text.includes(start));

    it.each([1, 3, 7, 19, 40])("keeps back what may be the start of a value when it arrives in pieces of %i characters across the limit", (size) => {
        for (const field of ["text", "thought"] as const) {
            const turn = turnFor();

            turn.append(field, "b".repeat(LIMIT - 12));

            for (let at = 0; at < SECRET.length; at += size) {
                turn.append(field, SECRET.slice(at, at + size));
            }

            turn.append(field, " and the rest of the reply");

            const shown = turn.toState()[field];

            expect(leaked(shown)).toEqual([]);
            expect(shown.length).toBeLessThanOrEqual(LIMIT);
            expect(turn.toState().truncated).toBe(true);
        }
    });

    it("masks a value that arrived whole before the cut, and keeps the text up to it", () => {
        const turn = turnFor();

        turn.append("text", "b".repeat(LIMIT - 30));
        turn.append("text", `${SECRET} and then a long tail ${"c".repeat(100)}`);

        const { text } = turn.toState();

        expect(text).toContain("***");
        expect(leaked(text)).toEqual([]);
    });

    it("adds nothing after the cut, to that field only", () => {
        const turn = turnFor();

        turn.append("text", "b".repeat(LIMIT + 10));
        turn.append("text", "ZZZ");
        turn.append("thought", "still thinking");

        expect(turn.toState().text).not.toContain("Z");
        expect(turn.toState().thought).toBe("still thinking");
        expect(turn.isCapped("text")).toBe(true);
        expect(turn.isCapped("thought")).toBe(false);
    });

    it("keeps a text that ends before the limit whole", () => {
        const turn = turnFor();

        turn.append("text", `a reply that ends with ${SECRET.slice(0, 12)}`);

        expect(turn.toState().text).toBe(`a reply that ends with ${SECRET.slice(0, 12)}`);
    });
});

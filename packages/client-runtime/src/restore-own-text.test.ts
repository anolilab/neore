import { describe, expect, it } from "vitest";

import { applyRestored, placeholderStrings } from "./restore-own-text";

const WITH = "Hello ⟦N0a1b2c3d⟧";

describe("placeholderStrings", () => {
    it("collects each distinct string that holds a placeholder, at any depth", () => {
        const messages = [
            {
                id: "a",
                parts: [
                    { text: WITH, type: "text" },
                    { text: "plain", type: "text" },
                ],
            },
            {
                id: "b",
                parts: [
                    { output: { value: WITH }, type: "tool" },
                    { text: "⟦N not a placeholder", type: "text" },
                ],
            },
        ];

        expect([...placeholderStrings(messages)]).toEqual([WITH]);
    });

    it("finds nothing in text with no placeholder", () => {
        expect(placeholderStrings([{ parts: [{ text: "Hello" }] }]).size).toBe(0);
    });
});

describe("applyRestored", () => {
    it("replaces the restored strings and keeps every untouched message by identity", () => {
        const untouched = { id: "b", parts: [{ text: "plain" }] };
        const touched = { id: "a", parts: [{ text: WITH }] };
        const result = applyRestored([touched, untouched], new Map([[WITH, "Hello Anna Müller"]]));

        expect(result[0]).toEqual({ id: "a", parts: [{ text: "Hello Anna Müller" }] });
        expect(result[1]).toBe(untouched);
    });

    it("returns the same list when nothing matches", () => {
        const list = [{ parts: [{ text: WITH }] }];

        expect(applyRestored(list, new Map())).toBe(list);
    });
});

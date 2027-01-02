import { describe, expect, it } from "vitest";

import type { SpotFacts } from "../agent/spots";
import { glanceLabel, labelOf, pageWords, SPOT_LIMITS, spotWords } from "./spot";

const facts: SpotFacts = {
    classes: "btn primary",
    id: "order",
    isPrivate: false,
    name: "Place order",
    path: "main > button#order",
    role: "button",
    tag: "button",
    testId: "place-order",
    text: "Place order",
};

// Put together, so no scanner reads the file as holding a key.
const KEY = ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0"].join("-");

describe("the words of a place", () => {
    it("bounds each one, on one line without invisible characters", () => {
        const long = "a\u{200B}b\n".repeat(500);
        const words = spotWords(
            { ...facts, classes: long, id: long, name: long, path: long, role: long, tag: long, testId: long, text: long },
            long,
        );

        for (const [key, limit] of Object.entries(SPOT_LIMITS)) {
            const value = words[key as keyof typeof words];

            if (typeof value === "string") {
                expect(value.length, key).toBeLessThanOrEqual(limit);
                expect(value, key).not.toMatch(/[\u{200B}\n]/u);
            }
        }

        expect(words.name).toHaveLength(SPOT_LIMITS.name);
        expect(words.frameSite).toBeDefined();
    });

    it("gives no name and no text of what is, holds or names a filled field", () => {
        const words = spotWords({ ...facts, isPrivate: true, name: "Card number 4242", text: "4242" });

        expect(words).toMatchObject({ id: "order", name: "", text: "" });
    });

    it("leaves a name or a text with a key in it out whole", () => {
        const words = spotWords({ ...facts, name: `Copy ${KEY}`, text: `Your key: ${KEY}` });

        expect(words).toMatchObject({ name: "", role: "button", text: "" });
        expect(JSON.stringify(words)).not.toContain(KEY);
    });

    it("keeps of a page's address no value, and only its site when the rest holds a key", () => {
        expect(pageWords("https://shop.example/cart?token=abc#x", "Cart").address).toBe("https://shop.example/cart?token=…");
        expect(pageWords(`https://shop.example/reset/${KEY}`, "Reset").address).toBe("https://shop.example");
        expect(pageWords("https://shop.example/", `Your key is ${KEY}`).title).toBe("");
    });

    it("says the kind and the name, or the text, in the label", () => {
        expect(labelOf(spotWords(facts))).toBe("button “Place order”");
        expect(labelOf(spotWords({ ...facts, name: "", role: "generic", tag: "div", text: "Total" }))).toBe("div “Total”");
        expect(labelOf(spotWords({ ...facts, isPrivate: true, role: "textbox", tag: "input" }))).toBe("textbox");
    });

    it("cleans the three words of a hover label as the note's words are", () => {
        expect(glanceLabel({ name: "Place order", role: "button", tag: "button" })).toBe("button “Place order”");
        expect(glanceLabel({ name: `Copy ${KEY}`, role: "generic", tag: "div" })).toBe("div");
        expect(glanceLabel({ name: "a\u{200B}b\n".repeat(200), role: "none", tag: "p" }).length).toBeLessThan(80);
    });
});

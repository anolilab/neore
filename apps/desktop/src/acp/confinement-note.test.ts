import { describe, expect, it } from "vitest";

import { confinementOf } from "./protocol";

describe("the confinement note of an agent's handshake", () => {
    it("reads the text the agent put in its answer's _meta", () => {
        expect(confinementOf({ "neore/confinement": "Windows confinement is on: Tier B." })).toBe("Windows confinement is on: Tier B.");
    });

    it("is empty when the agent said nothing, or said something that is not text", () => {
        expect(confinementOf(undefined)).toBe("");
        expect(confinementOf(null)).toBe("");
        expect(confinementOf("on")).toBe("");
        expect(confinementOf({})).toBe("");
        expect(confinementOf({ "neore/confinement": 1 })).toBe("");
        expect(confinementOf({ "neore/confinement": { on: true } })).toBe("");
    });

    it("keeps a long note short, since it is shown in a line of the window", () => {
        expect(confinementOf({ "neore/confinement": `${"x".repeat(5000)}` })).toHaveLength(600);
    });
});

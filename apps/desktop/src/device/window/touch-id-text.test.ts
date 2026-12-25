import { describe, expect, it } from "vitest";

import { touchIdStatus } from "./touch-id-text";

describe(touchIdStatus, () => {
    it("says how a password gets there, and that one is there", () => {
        expect(touchIdStatus({ allowed: true, note: null, saved: false, unavailable: null })).toContain("tick the box");
        expect(touchIdStatus({ allowed: true, note: null, saved: true, unavailable: null })).toBe("A password is saved on this Mac.");
    });

    it("says nothing of a switch that is off but why it cannot go on", () => {
        expect(touchIdStatus({ allowed: false, note: null, saved: false, unavailable: null })).toBe("");
        expect(touchIdStatus({ allowed: false, note: null, saved: false, unavailable: "This Mac has no Touch ID." })).toBe("This Mac has no Touch ID.");
    });

    it("says what happened to a password that is gone", () => {
        expect(touchIdStatus({ allowed: true, note: "The saved password was deleted because sudo did not accept it.", saved: false, unavailable: null })).toMatch(
            /^No password is saved\..*sudo did not accept it\.$/u,
        );
    });
});

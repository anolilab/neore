/**
 * The organization's ceiling on a chat's permission mode: which policy states give which ceiling, and how a stored (or default)
 * mode is held at it.
 */
import { describe, expect, it } from "vitest";

import { clampThreadMode, maxThreadModeOf, maxThreadModeOfState, modeAboveCeiling, refusesModeSave } from "./thread-mode-ceiling";
import type { RunPolicy } from "./run-settings";

const withCeiling = (maxThreadMode?: "auto" | "supervised"): RunPolicy => {
    return { kind: "policy", policy: { ...(maxThreadMode && { maxThreadMode }), schemaVersion: 1 } };
};

describe("maxThreadModeOf", () => {
    it("is no ceiling for a space with no policy, and for a policy that sets none", () => {
        expect(maxThreadModeOf({ kind: "none" })).toBeUndefined();
        expect(maxThreadModeOf(withCeiling())).toBeUndefined();
    });

    it("is the ceiling the policy sets", () => {
        expect(maxThreadModeOf(withCeiling("auto"))).toBe("auto");
        expect(maxThreadModeOf(withCeiling("supervised"))).toBe("supervised");
    });

    it("fails closed: a stored policy that no longer parses, or a lookup that failed, is supervised", () => {
        expect(maxThreadModeOf({ kind: "unreadable", locked: new Set() })).toBe("supervised");
        expect(maxThreadModeOf({ failed: true, kind: "unreadable", locked: new Set() })).toBe("supervised");
    });
});

describe("clampThreadMode", () => {
    it("changes nothing without a ceiling", () => {
        expect(clampThreadMode("full", undefined)).toBe("full");
        expect(clampThreadMode("supervised", undefined)).toBe("supervised");
        expect(clampThreadMode(null, undefined)).toBeNull();
        expect(clampThreadMode(undefined, undefined)).toBeNull();
    });

    it("holds full at an auto ceiling, and leaves auto and the default alone", () => {
        expect(clampThreadMode("full", "auto")).toBe("auto");
        expect(clampThreadMode("auto", "auto")).toBe("auto");
        expect(clampThreadMode("supervised", "auto")).toBe("supervised");
        expect(clampThreadMode(null, "auto")).toBeNull();
    });

    it("holds every mode, and the default (which is auto), at a supervised ceiling", () => {
        expect(clampThreadMode("full", "supervised")).toBe("supervised");
        expect(clampThreadMode("auto", "supervised")).toBe("supervised");
        expect(clampThreadMode("supervised", "supervised")).toBe("supervised");
        expect(clampThreadMode(null, "supervised")).toBe("supervised");
        expect(clampThreadMode(undefined, "supervised")).toBe("supervised");
    });
});

describe("modeAboveCeiling", () => {
    it("forbids nothing without a ceiling", () => {
        expect(modeAboveCeiling("full", undefined)).toBe(false);
    });

    it("forbids the modes that rank above it, and never one at or below it", () => {
        expect(modeAboveCeiling("full", "auto")).toBe(true);
        expect(modeAboveCeiling("auto", "auto")).toBe(false);
        expect(modeAboveCeiling("auto", "supervised")).toBe(true);
        expect(modeAboveCeiling("full", "supervised")).toBe(true);
        expect(modeAboveCeiling("supervised", "supervised")).toBe(false);
    });
});

describe("maxThreadModeOfState", () => {
    it("is none for no policy and for one with no ceiling, the policy's otherwise, and supervised for an unreadable one", () => {
        expect(maxThreadModeOfState({ kind: "none" })).toBeUndefined();
        expect(maxThreadModeOfState({ kind: "policy", policy: { schemaVersion: 1 } })).toBeUndefined();
        expect(maxThreadModeOfState({ kind: "policy", policy: { maxThreadMode: "auto", schemaVersion: 1 } })).toBe("auto");
        expect(maxThreadModeOfState({ kind: "unreadable" })).toBe("supervised");
    });
});

describe("refusesModeSave", () => {
    it("refuses a save that raises a mode above the ceiling", () => {
        expect(refusesModeSave("full", "auto", "auto")).toBe(true);
        expect(refusesModeSave("full", "supervised", "auto")).toBe(true);
        expect(refusesModeSave("auto", "supervised", "supervised")).toBe(true);
        expect(refusesModeSave("full", undefined, "supervised")).toBe(true);
        // Never set is the default, auto: setting auto explicitly under a supervised ceiling is no lowering.
        expect(refusesModeSave("auto", undefined, "supervised")).toBe(true);
    });

    it("never refuses a save that lowers a stored mode, even to a mode still above the ceiling", () => {
        expect(refusesModeSave("auto", "full", "supervised")).toBe(false);
        expect(refusesModeSave("supervised", "full", "supervised")).toBe(false);
        expect(refusesModeSave("supervised", "auto", "supervised")).toBe(false);
        expect(refusesModeSave("auto", "full", "auto")).toBe(false);
    });

    it("never refuses a save that repeats the stored mode", () => {
        expect(refusesModeSave("full", "full", "supervised")).toBe(false);
        expect(refusesModeSave("auto", "auto", "supervised")).toBe(false);
    });

    it("refuses nothing without a ceiling, and nothing at or below it", () => {
        expect(refusesModeSave("full", "supervised", undefined)).toBe(false);
        expect(refusesModeSave("auto", "supervised", "auto")).toBe(false);
        expect(refusesModeSave("supervised", undefined, "supervised")).toBe(false);
    });
});

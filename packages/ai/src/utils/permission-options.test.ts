import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { PermissionOptionLike } from "./permission-options";
import { allowSays, answerableOptions, isPlanLike, reachOf } from "./permission-options";

const SHARED = JSON.parse(readFileSync(new URL("../../../device-core/tests/common/permission_options.json", import.meta.url), "utf8")) as {
    lists: { answerable: string[]; options: PermissionOptionLike[]; plan: boolean }[];
    reach: { id: string; name: string; plan: boolean; reach: 0 | 1 | 2 | null }[];
};

describe("how far an agent's option reaches", () => {
    it.each(SHARED.reach)("$id “$name” (plan: $plan) is $reach, as the core says", ({ id, name, plan, reach }) => {
        expect(reachOf({ name, optionId: id }, plan) ?? null).toBe(reach);
    });

    it.each(SHARED.lists)("leaves $answerable to answer with, as the core does", ({ answerable, options, plan }) => {
        expect(answerableOptions(options, plan).map((option) => option.optionId)).toStrictEqual(answerable);
    });
});

describe("what the agent calls its allow", () => {
    const said = (name: string, request: Parameters<typeof allowSays>[1]) => allowSays([{ kind: "allow_once", name, optionId: "yes" }], request);

    it("is said for a plan, and wherever it lets later steps through", () => {
        expect(said("Yes", { kind: "switch_mode" })).toBe("Yes");
        expect(said("Yes", { kind: "execute", plan: "1. Do it" })).toBe("Yes");
        expect(said("Yes, and approve later steps automatically", { kind: "other" })).toBe("Yes, and approve later steps automatically");
        expect(said("Yes", { kind: "other" })).toBeUndefined();
        expect(said("Allow `auto-deploy`", { command: "auto-deploy", kind: "execute" })).toBeUndefined();
        expect(allowSays([], { kind: "switch_mode" })).toBeUndefined();
    });
});

describe("a request read as a plan", () => {
    it("is one that says so, brought a plan, or names nothing of a call in its options", () => {
        expect(isPlanLike({ kind: "switch_mode" })).toBe(true);
        expect(isPlanLike({ kind: "execute", plan: "1. Do it" })).toBe(true);
        expect(isPlanLike({ kind: "other" })).toBe(true);
        expect(isPlanLike({})).toBe(true);
        expect(isPlanLike({ command: "npm test", kind: "other" })).toBe(false);
        expect(isPlanLike({ kind: "edit" })).toBe(false);
    });
});

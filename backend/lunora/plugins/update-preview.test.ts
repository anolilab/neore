import { describe, expect, it } from "vitest";

import type { PlanEntry } from "../skills/bundle-plan";
import type { PreviewChild } from "./update-preview";
import { describeUpdate } from "./update-preview";

const child = (extra: Partial<PreviewChild>): PreviewChild => {
    return {
        cronExpression: "",
        currentHash: "h",
        entryKey: "group:panel",
        hasMessages: false,
        keptApartFromGroups: false,
        keptOnRemoval: false,
        kind: "group",
        namedByGroups: [],
        timezone: "",
        title: "Panel",
        triggerType: "",
        webhookScheme: "",
        ...extra,
    };
};

// The new file has a skill under the key the installed group chat had.
const skillAtGroupKey = [{ key: "group:panel", kind: "skill", title: "Panel skill", warnings: [] }] as unknown as PlanEntry[];

describe("describeUpdate: a delete of a group whose key now holds another kind", () => {
    it("says kept when the group has messages or pins, and does not list it as replaced on a downgrade", () => {
        const { plan, replaces } = describeUpdate([{ action: "delete", entryKey: "group:panel" }], skillAtGroupKey, [child({ hasMessages: true })], true);

        expect(plan[0]?.reason).toContain("Kept and taken out of the plugin");
        expect(plan[0]?.reason).not.toContain("Removed");
        expect(replaces).toStrictEqual([]);
    });

    it("says removed when the group is empty, and lists it as replaced on a downgrade", () => {
        const { plan, replaces } = describeUpdate([{ action: "delete", entryKey: "group:panel" }], skillAtGroupKey, [child({})], true);

        expect(plan[0]?.reason).toContain("Removed");
        expect(replaces).toHaveLength(1);
    });
});

describe("describeUpdate: a dropped skill that removal keeps", () => {
    const skill = child({ entryKey: "skill:a", keptOnRemoval: true, kind: "skill" });

    it("says kept and does not list it as replaced on a downgrade", () => {
        const { plan, replaces } = describeUpdate([{ action: "delete", entryKey: "skill:a" }], [], [skill], true);

        expect(plan[0]?.reason).toContain("Kept as yours");
        expect(replaces).toStrictEqual([]);
    });

    it("still lists a skill that removal deletes", () => {
        const { replaces } = describeUpdate([{ action: "delete", entryKey: "skill:a" }], [], [{ ...skill, keptOnRemoval: false }], true);

        expect(replaces).toHaveLength(1);
    });
});

describe("describeUpdate: a skill only a deleted group names", () => {
    const skill = child({ entryKey: "skill:a", keptOnRemoval: true, kind: "skill", namedByGroups: ["group:panel"] });
    const plan = [
        { action: "delete", entryKey: "group:panel" },
        { action: "delete", entryKey: "skill:a" },
    ] as const;

    it("lists the skill as deleted when its only group is deleted too", () => {
        const { plan: steps, replaces } = describeUpdate(plan, [], [child({}), skill], true);

        expect(steps[1]?.reason).toBeUndefined();
        expect(replaces.map((step) => step.entryKey)).toStrictEqual(["group:panel", "skill:a"]);
    });

    it("keeps it when the group has messages, is not deleted, or another chat or a rating holds the skill", () => {
        expect(describeUpdate(plan, [], [child({ hasMessages: true }), skill], true).replaces.map((step) => step.entryKey)).toStrictEqual([]);
        expect(describeUpdate([plan[1]], [], [child({}), skill], true).replaces).toStrictEqual([]);
        expect(describeUpdate(plan, [], [child({}), { ...skill, keptApartFromGroups: true }], true).replaces.map((step) => step.entryKey)).toStrictEqual([
            "group:panel",
        ]);
    });
});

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
        keptOnRemoval: false,
        kind: "group",
        sharedPrivately: false,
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
    it("says kept while the group has messages or pins, and still lists it as replaced on a downgrade", () => {
        const { plan, replaces } = describeUpdate([{ action: "delete", entryKey: "group:panel" }], skillAtGroupKey, [child({ hasMessages: true })], true);

        expect(plan[0]?.reason).toContain("Kept and taken out of the plugin while it has messages or pins");
        // The messages can be gone before the update runs, so the delete is listed.
        expect(replaces).toHaveLength(1);
    });

    it("says kept while the group is shared privately, and still lists it as replaced on a downgrade", () => {
        const { plan, replaces } = describeUpdate([{ action: "delete", entryKey: "group:panel" }], skillAtGroupKey, [child({ sharedPrivately: true })], true);

        expect(plan[0]?.reason).toContain("Kept and taken out of the plugin");
        expect(plan[0]?.reason).toContain("shared");
        expect(replaces).toHaveLength(1);
    });

    it("says removed when the group is empty, and lists it as replaced on a downgrade", () => {
        const { plan, replaces } = describeUpdate([{ action: "delete", entryKey: "group:panel" }], skillAtGroupKey, [child({})], true);

        expect(plan[0]?.reason).toContain("Removed");
        expect(replaces).toHaveLength(1);
    });
});

describe("describeUpdate: a dropped skill", () => {
    const skill = child({ entryKey: "skill:a", keptOnRemoval: true, kind: "skill" });

    it("says kept while a skill is rated, and still lists it as replaced on a downgrade", () => {
        const { plan, replaces } = describeUpdate([{ action: "delete", entryKey: "skill:a" }], [], [skill], true);

        expect(plan[0]?.reason).toContain("Kept as yours and taken out of the plugin while it has ratings");
        // The ratings can be gone before the update runs, so the delete is listed.
        expect(replaces).toHaveLength(1);
    });

    it("says removed unless a group chat uses it, and lists an unrated skill", () => {
        const { plan, replaces } = describeUpdate([{ action: "delete", entryKey: "skill:a" }], [], [{ ...skill, keptOnRemoval: false }], true);

        expect(plan[0]?.reason).toContain("unless a group chat still uses it");
        expect(replaces).toHaveLength(1);
    });

    it("lists the skill whether or not its group is deleted in the same plan", () => {
        const plan = [
            { action: "delete", entryKey: "group:panel" },
            { action: "delete", entryKey: "skill:a" },
        ] as const;
        const unrated = { ...skill, keptOnRemoval: false };

        expect(describeUpdate(plan, [], [child({}), unrated], true).replaces.map((step) => step.entryKey)).toStrictEqual(["group:panel", "skill:a"]);
        expect(describeUpdate([plan[1]], [], [child({}), unrated], true).replaces.map((step) => step.entryKey)).toStrictEqual(["skill:a"]);
    });
});

import { describe, expect, it } from "vitest";

import { canReadSkill, canWriteSkill, changesSkillTools, isMarketplaceSkill, isSkillOwner, sameSkillValue, skillAccessLevel, skillVisibility } from "./access";

const owner = { organizationId: "org-a", userId: "owner" };
const orgMate = { organizationId: "org-a", organizationRole: "member", userId: "mate" };
const orgAdmin = { organizationId: "org-a", organizationRole: "admin", userId: "admin" };
const stranger = { organizationId: "org-b", userId: "stranger" };

describe("skill access", () => {
    it("treats a missing visibility as private", () => {
        expect(skillVisibility({ visibility: undefined })).toBe("private");
        expect(skillVisibility({ visibility: "something-else" })).toBe("private");
    });

    it("keeps a private skill private even when it carries the organization id", () => {
        // `createSkill` stamps the active organization onto private skills too —
        // the old check treated that as sharing.
        const skill = { organizationId: "org-a", userId: "owner", visibility: "private" };

        expect(canReadSkill(skill, owner)).toBe(true);
        expect(canReadSkill(skill, orgMate)).toBe(false);
        expect(canWriteSkill(skill, orgMate)).toBe(false);
        expect(canWriteSkill(skill, orgAdmin)).toBe(false);
        expect(canReadSkill(skill, stranger)).toBe(false);
        expect(isMarketplaceSkill(skill)).toBe(false);
    });

    it("shares an organization skill with that organization only", () => {
        const skill = { organizationId: "org-a", userId: "owner", visibility: "organization" };

        expect(canReadSkill(skill, orgMate)).toBe(true);
        expect(isSkillOwner(skill, orgMate)).toBe(false);
        expect(canReadSkill(skill, stranger)).toBe(false);
        expect(canReadSkill(skill, { userId: "mate" })).toBe(false);
        expect(isMarketplaceSkill(skill)).toBe(false);
    });

    it("lets only the owner and the organization's admins edit an organization skill", () => {
        const skill = { organizationId: "org-a", userId: "owner", visibility: "organization" };

        expect(canWriteSkill(skill, owner)).toBe(true);
        expect(canWriteSkill(skill, orgMate)).toBe(false);
        expect(canWriteSkill(skill, orgAdmin)).toBe(true);
        expect(canWriteSkill(skill, { ...orgMate, organizationRole: "owner" })).toBe(true);
        expect(canWriteSkill(skill, { ...orgMate, organizationRole: "member,admin" })).toBe(true);
        expect(canWriteSkill(skill, { ...orgMate, organizationRole: undefined })).toBe(false);
        // An admin of ANOTHER organization is a stranger here.
        expect(canWriteSkill(skill, { ...stranger, organizationRole: "admin" })).toBe(false);
    });

    it("lets anyone read a public skill but only the owner write it", () => {
        const skill = { organizationId: undefined, userId: "owner", visibility: "public" };

        expect(canReadSkill(skill, stranger)).toBe(true);
        expect(canWriteSkill(skill, stranger)).toBe(false);
        expect(canWriteSkill(skill, owner)).toBe(true);
        expect(isMarketplaceSkill(skill)).toBe(true);
    });

    it("rejects a null skill as a marketplace skill", () => {
        expect(isMarketplaceSkill(null)).toBe(false);
    });
});

describe("access levels", () => {
    const callers = [owner, orgAdmin, { ...orgMate, organizationRole: "owner" }, orgMate, stranger];
    const levels = [undefined, "none", "view", "edit"];

    // [owner, admin, organization owner, member, another organization]
    const may = { everyone: [true, true, true, true, false], managers: [true, true, true, false, false], ownerOnly: [true, false, false, false, false] };

    it.each(levels)("an organization skill at level %s is written by the owner and admins, and by members only at edit", (orgAccess) => {
        const skill = { orgAccess, organizationId: "org-a", userId: "owner", visibility: "organization" };

        expect(callers.map((caller) => canWriteSkill(skill, caller))).toStrictEqual(orgAccess === "edit" ? may.everyone : may.managers);
        // A level never changes who reads.
        expect(callers.map((caller) => canReadSkill(skill, caller))).toStrictEqual(may.everyone);
    });

    it.each(["private", "public", undefined])("a level does nothing to a %s skill", (visibility) => {
        const skill = { orgAccess: "edit", organizationId: "org-a", userId: "owner", visibility };

        expect(skillAccessLevel(skill)).toBeNull();
        expect(callers.map((caller) => canWriteSkill(skill, caller))).toStrictEqual(may.ownerOnly);
    });

    it("reads an absent or cleared level as none, and ignores a word it does not know", () => {
        const at = (orgAccess: string | undefined) => skillAccessLevel({ orgAccess, visibility: "organization" });

        expect([at(undefined), at("none"), at("suggest-unknown"), at("view"), at("edit")]).toStrictEqual([null, null, null, "view", "edit"]);
    });

    it("compares a tool set by its members, not their order or an empty list", () => {
        const current = { additionalTools: ["a", "b"], disabledTools: [] };

        expect(changesSkillTools(current, { additionalTools: ["b", "a"] })).toBe(false);
        expect(changesSkillTools(undefined, { additionalTools: [] })).toBe(false);
        expect(changesSkillTools(current, { additionalTools: ["a"] })).toBe(true);
        expect(changesSkillTools(current, { additionalTools: ["a", "b"], disabledTools: ["c"] })).toBe(true);
        expect(changesSkillTools(current, {})).toBe(true);
        expect(changesSkillTools(current, { ...current, searchMode: "chat" })).toBe(true);
        expect(changesSkillTools({ searchMode: "web" }, { searchMode: "web" })).toBe(false);
    });

    it("compares stored values by what they say", () => {
        expect(sameSkillValue({ a: 1, b: [] }, { a: 1 })).toBe(true);
        // Parsed, so the keys arrive in the order written.
        expect(sameSkillValue(JSON.parse('{"b":2,"a":1}'), { a: 1, b: 2 })).toBe(true);
        expect(sameSkillValue([], undefined)).toBe(true);
        expect(sameSkillValue({}, undefined)).toBe(true);
        expect(sameSkillValue(["a", "b"], ["b", "a"])).toBe(false);
        expect(sameSkillValue("", undefined)).toBe(false);
    });
});

/**
 * Who may see or change a skill.
 *
 * `skills` is a `.global()` table with no row-level security, so these checks are
 * the ONLY control between one user's private instructions and everyone else.
 * Every procedure that reads or writes a skill by id must go through them.
 *
 * `organizationId` is NOT a sharing signal on its own: `createSkill` stamps the
 * active organization onto every skill, private ones included. Only
 * `visibility: "organization"` opens a skill to the rest of that organization —
 * to read and, opt-in per member, to enable. Editing it stays with the owner and
 * the organization's admins, unless the owner set the access level `edit`, which
 * lets every member of that organization edit it.
 */

export type SkillVisibility = "organization" | "private" | "public";

export interface SkillAccessSubject {
    organizationId?: string | null;
    /** The subject's role in `organizationId` (`member`, `admin`, `owner`). */
    organizationRole?: string | null;
    userId: string;
}

export interface SkillAccessTarget {
    orgAccess?: string | null;
    organizationId?: string | null;
    userId: string;
    visibility?: string | null;
}

/** Legacy rows have no `visibility`; they were created private. */
export const skillVisibility = (skill: Pick<SkillAccessTarget, "visibility">): SkillVisibility => {
    const { visibility } = skill;

    return visibility === "public" || visibility === "organization" ? visibility : "private";
};

const isSharedWithOrganization = (skill: SkillAccessTarget, subject: SkillAccessSubject): boolean =>
    skillVisibility(skill) === "organization" && !!subject.organizationId && skill.organizationId === subject.organizationId;

const SKILL_ACCESS_LEVELS = ["edit", "suggest", "view"] as const;

export type SkillAccessLevel = (typeof SKILL_ACCESS_LEVELS)[number];

/**
 * The level the owner set for the other members, or `null` when there is none: an absent or `none` value, or a skill that is not
 * shared with its organization, behaves as a skill without levels. `view` changes nothing for a member (they read); it says so
 * explicitly. `suggest` lets a member who cannot write it offer a change (`canSuggestSkill`).
 */
export const skillAccessLevel = (skill: Pick<SkillAccessTarget, "orgAccess" | "visibility">): SkillAccessLevel | null => {
    const level = SKILL_ACCESS_LEVELS.find((known) => known === skill.orgAccess);

    return skillVisibility(skill) === "organization" && level !== undefined ? level : null;
};

/** Owner, a member of the organization it is shared with, or anyone when public. */
export const canReadSkill = (skill: SkillAccessTarget, subject: SkillAccessSubject): boolean =>
    skill.userId === subject.userId || skillVisibility(skill) === "public" || isSharedWithOrganization(skill, subject);

/** Organization roles that may edit a skill someone else shared with the organization. */
const SKILL_EDITOR_ROLES: ReadonlySet<string> = new Set(["admin", "owner"]);

/** Whether a role grants editing; better-auth stores several roles as one comma-separated string. */
export const isSkillEditorRole = (role: string | null | undefined): boolean => !!role && role.split(",").some((part) => SKILL_EDITOR_ROLES.has(part.trim()));

/**
 * Owner, an admin/owner of the organization it is shared with, or at level `edit`
 * any member of it. Otherwise a plain member may read and enable a shared skill
 * but not rewrite what every member runs. Public does not grant write.
 */
export const canWriteSkill = (skill: SkillAccessTarget, subject: SkillAccessSubject): boolean =>
    skill.userId === subject.userId ||
    (isSharedWithOrganization(skill, subject) && (isSkillEditorRole(subject.organizationRole) || skillAccessLevel(skill) === "edit"));

/** At level `suggest`: a member of the skill's organization who cannot write it offers a change, which someone who can decides. */
export const canSuggestSkill = (skill: SkillAccessTarget, subject: SkillAccessSubject): boolean =>
    isSharedWithOrganization(skill, subject) && skillAccessLevel(skill) === "suggest" && !canWriteSkill(skill, subject);

interface ToolSet {
    additionalTools?: ReadonlyArray<string>;
    disabledTools?: ReadonlyArray<string>;
    /** Replaces the run's base tool set (`chat/lib/tool-builder.ts`), so it is part of which tools a run has. */
    searchMode?: string;
}

const sameTools = (a: ReadonlyArray<string> | undefined, b: ReadonlyArray<string> | undefined): boolean => {
    const left = new Set(a);
    const right = new Set(b);

    return left.size === right.size && [...left].every((tool) => right.has(tool));
};

/**
 * Whether writing `next` in place of `current` would change which tools a run of the skill has. A tool widens what every member's
 * run can do, so at level `edit` only the owner changes it.
 */
export const changesSkillTools = (current: ToolSet | undefined, next: ToolSet): boolean =>
    !sameTools(current?.additionalTools, next.additionalTools) ||
    !sameTools(current?.disabledTools, next.disabledTools) ||
    (current?.searchMode || undefined) !== (next.searchMode || undefined);

/** A value with what says nothing left out: absent fields, empty lists and empty objects; keys in one order. */
const meaningOf = (value: unknown): unknown => {
    if (Array.isArray(value)) {
        return value.length === 0 ? undefined : value.map((item) => meaningOf(item));
    }

    if (value === null || typeof value !== "object") {
        return value;
    }

    const entries = Object.entries(value)
        .map(([key, item]) => [key, meaningOf(item)] as const)
        .filter(([, item]) => item !== undefined)
        .toSorted(([a], [b]) => a.localeCompare(b));

    return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

/** A stored value of a skill in one spelling, for comparing and hashing. */
export const canonicalSkillValue = (value: unknown): string => JSON.stringify(meaningOf(value)) ?? "";

/** Whether two stored values of a skill say the same, however they were written. */
export const sameSkillValue = (a: unknown, b: unknown): boolean => canonicalSkillValue(a) === canonicalSkillValue(b);

/**
 * Whether `skill` holds text someone other than `userId` may have written: a skill they do not own, one shared with an organization now
 * (its admins, and its members at `edit`, may rewrite it), one someone else wrote into (`othersWroteAt`: a write by another, an accepted
 * suggestion, a fork of another's), a plugin's, whose text its publisher wrote, and one imported from a file or a repository (a teammate's
 * bundle is saved as an upload): any of those may be a member of the person's organization. A run that reads such a skill marks its chat
 * (`executor.ts`), and a fork of one keeps saying so (`marketplace.ts#forkSkill`).
 */
export const skillHoldsOthersText = (
    userId: string,
    skill: Pick<SkillAccessTarget, "userId" | "visibility"> & { othersWroteAt?: number; pluginInstallId?: string; source: { type: string } },
): boolean =>
    skill.userId !== userId ||
    skillVisibility(skill) === "organization" ||
    skill.othersWroteAt !== undefined ||
    skill.pluginInstallId !== undefined ||
    skill.source.type === "plugin" ||
    skill.source.type === "upload" ||
    skill.source.type === "github";

/** Deleting and re-scoping a skill are the owner's alone. */
export const isSkillOwner = (skill: SkillAccessTarget, subject: SkillAccessSubject): boolean => skill.userId === subject.userId;

/** Marketplace reads: public only, regardless of who owns it. */
export const isMarketplaceSkill = (skill: SkillAccessTarget | null | undefined): skill is SkillAccessTarget => !!skill && skillVisibility(skill) === "public";

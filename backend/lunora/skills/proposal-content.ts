/** What a skill suggestion is bound to and measured against: the version and a hash of the three fields that move it. */
import type { Doc } from "../_generated/dataModel";
import { sha256Hex } from "../lib/crypto";
import { canonicalSkillValue, skillAccessLevel } from "./access";

/** The fields a suggestion can change: the ones that move a skill's version. */
export type SuggestedContent = Partial<Pick<Doc<"skills">, "config" | "instructions" | "variables">>;

export const contentHashOf = async (content: SuggestedContent): Promise<string> =>
    await sha256Hex(canonicalSkillValue({ config: content.config, instructions: content.instructions, variables: content.variables }));

export const versionOf = (skill: Pick<Doc<"skills">, "currentVersion">): number => skill.currentVersion || 1;

export const revisionOf = async (skill: Doc<"skills">): Promise<string> => `${String(versionOf(skill))}:${await contentHashOf(skill)}`;

/**
 * Whether the skill still takes this suggestion: at `suggest` for the same organization, in the period the suggestion was made in. An
 * owner who switches suggestions off and on again starts a new one.
 */
export const takesSuggestion = (skill: Doc<"skills">, proposal: Pick<Doc<"contentProposals">, "createdAt" | "organizationId">): boolean =>
    skillAccessLevel(skill) === "suggest" && skill.organizationId === proposal.organizationId && proposal.createdAt >= (skill.suggestingSince ?? 0);

/**
 * Whether an accept wrote this suggestion and stopped before marking it: someone claimed it, and the skill holds its content past the
 * base. Never true of one nobody claimed, so the same words written another way are no accept.
 */
export const suggestionApplied = async (
    skill: Doc<"skills">,
    proposal: Pick<Doc<"contentProposals">, "baseRevision" | "claimedAt" | "contentHash">,
): Promise<boolean> =>
    proposal.claimedAt > 0 && versionOf(skill) > Number(proposal.baseRevision.split(":", 1)[0]) && (await contentHashOf(skill)) === proposal.contentHash;

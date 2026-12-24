/** What a rule-file suggestion is bound to: one file, by the SHA-256 of everything it holds. Other files may have moved meanwhile. */
import type { Doc } from "../_generated/dataModel";
import { sha256Hex } from "../lib/crypto";
import { isLegacyContextFile, normalizeRuleFiles, type RuleFile } from "./rule-files";

/** The state of a file that is not there: the base of an `add`, and what a `remove` leaves behind. */
export const ABSENT_FILE = "absent";

export type RuleFileChange = { file: RuleFile; op: "add" | "replace" } | { fileId: string; op: "remove" };

export const changedFileId = (change: RuleFileChange): string => (change.op === "remove" ? change.fileId : change.file.id);

export const ruleFileState = async (files: ReadonlyArray<RuleFile>, fileId: string): Promise<string> => {
    const file = files.find((candidate) => candidate.id === fileId);

    return file === undefined
        ? ABSENT_FILE
        : await sha256Hex(JSON.stringify([file.id, file.title, file.mode, file.globs ?? [], file.content, file.description ?? ""]));
};

/** The list after the change: a new file goes last, a replaced one keeps its place. */
export const applyRuleFileChange = (files: ReadonlyArray<RuleFile>, change: RuleFileChange): RuleFile[] => {
    if (change.op === "add") {
        return [...files, change.file];
    }

    if (change.op === "remove") {
        return files.filter((file) => file.id !== change.fileId);
    }

    return files.map((file) => (file.id === change.file.id ? change.file : file));
};

/**
 * The changed list held to the limits a save holds it to, refused with the save's own errors. A legacy `context` is not a file a
 * suggestion can touch and stays where it is, so it only counts toward the number of files.
 */
export const normalizeRuleFileChange = (current: RuleFile[], change: RuleFileChange): RuleFile[] => {
    const files = current.filter((file) => !isLegacyContextFile(file));

    return normalizeRuleFiles(applyRuleFileChange(files, change), { alongside: current.length - files.length, stored: current });
};

/**
 * Whether the project still takes this suggestion: at `suggest` for the same organization, in the period the suggestion was made in.
 * An owner who switches suggestions off and on again starts a new one.
 */
export const takesRuleFileSuggestion = (
    project: Pick<Doc<"projects">, "organizationId" | "ruleFileOrgAccess" | "ruleFileSuggestingSince">,
    proposal: Pick<Doc<"contentProposals">, "createdAt" | "organizationId">,
): boolean =>
    project.ruleFileOrgAccess === "suggest" &&
    project.organizationId === proposal.organizationId &&
    proposal.createdAt >= (project.ruleFileSuggestingSince ?? 0);

/**
 * Whether an accept wrote this suggestion and stopped before marking it: someone claimed it, and the file is in the state the
 * suggestion leaves. Never true of one nobody claimed.
 */
export const ruleFileSuggestionApplied = async (
    files: ReadonlyArray<RuleFile>,
    proposal: Pick<Doc<"contentProposals">, "claimedAt" | "contentHash" | "itemRef">,
): Promise<boolean> => proposal.claimedAt > 0 && (await ruleFileState(files, proposal.itemRef ?? "")) === proposal.contentHash;

import type { ComputerSkill } from "../hooks/use-computer-skills-call";

/** The most skills one read takes (`devices/lib/computer-skill-names.ts`). */
export const MAX_PICKED = 10;

/** A skill of the account that came from a computer (`skills/computer-copies.ts#listComputerCopies`). */
export interface ComputerCopy {
    changedHere: boolean;
    deviceId: string;
    folder: string;
    name: string;
    sha256: string;
    skillId: string;
    slug: string;
}

/** `changedThere`: the file is newer than the account's copy. `changedHere`: only the copy was edited. `changedBoth`: an update would replace that edit. */
export type ComputerSkillState = "changedBoth" | "changedHere" | "changedThere" | "new" | "same" | "unreadable";

export const placeKey = ({ folder, name }: Pick<ComputerSkill, "folder" | "name">): string => `${folder}/${name}`;

/**
 * The account's copy of a skill on this computer: the one taken from this very place, else one with the same text, since tools often link one
 * skill into each other's folders and it is the same skill under every one of them.
 */
export const copyOf = (skill: ComputerSkill, deviceId: string, copies: ReadonlyArray<ComputerCopy>): ComputerCopy | undefined =>
    copies.find((copy) => copy.deviceId === deviceId && placeKey(copy as Pick<ComputerSkill, "folder" | "name">) === placeKey(skill)) ??
    copies.find((copy) => skill.sha256 !== undefined && copy.sha256 === skill.sha256);

export const stateOf = (skill: ComputerSkill, copy: ComputerCopy | undefined): ComputerSkillState => {
    if (skill.status !== "found" || skill.sha256 === undefined) {
        return "unreadable";
    }

    if (copy === undefined) {
        return "new";
    }

    if (copy.sha256 === skill.sha256) {
        return copy.changedHere ? "changedHere" : "same";
    }

    return copy.changedHere ? "changedBoth" : "changedThere";
};

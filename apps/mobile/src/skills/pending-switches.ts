import type { SkillRow } from "./skills-api";

/** Switches flipped on this phone and not yet confirmed by the server's list, by skill id. */
export type PendingSwitches = Readonly<Record<string, boolean>>;

/** The rows with each pending switch applied, so a flipped switch holds its new position until the server's list agrees. */
export const applyPending = (rows: SkillRow[], pending: PendingSwitches): SkillRow[] =>
    rows.map((row) => {
        const flipped = pending[row.id];

        return flipped === undefined ? row : { ...row, isEnabled: flipped };
    });

/** `pending` without the switch of one skill, once its own write is done (confirmed, refused or never answered). */
export const dropPending = (pending: PendingSwitches, skillId: string): PendingSwitches =>
    Object.fromEntries(Object.entries(pending).filter(([id]) => id !== skillId));

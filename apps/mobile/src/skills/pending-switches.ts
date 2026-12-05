import type { SkillRow } from "./skills-api";

/** Switches flipped on this phone and not yet confirmed by the server's list, by skill id. */
export type PendingSwitches = Readonly<Record<string, boolean>>;

/** The rows with each pending switch applied, so a flipped switch holds its new position until the server's list agrees. */
export const applyPending = (rows: SkillRow[], pending: PendingSwitches): SkillRow[] =>
    rows.map((row) => {
        const flipped = pending[row.id];

        return flipped === undefined ? row : { ...row, isEnabled: flipped };
    });

/** Drops each pending switch the server's rows now agree with, or whose skill is gone. Returns `pending` itself when nothing changes. */
export const settlePending = (rows: SkillRow[], pending: PendingSwitches): PendingSwitches => {
    const byId = new Map(rows.map((row) => [row.id, row.isEnabled]));
    const remaining = Object.entries(pending).filter(([id, isOn]) => byId.has(id) && byId.get(id) !== isOn);

    return remaining.length === Object.keys(pending).length ? pending : Object.fromEntries(remaining);
};

/** `pending` without the switch of one skill, whether it was confirmed, refused or never answered. */
export const dropPending = (pending: PendingSwitches, skillId: string): PendingSwitches =>
    Object.fromEntries(Object.entries(pending).filter(([id]) => id !== skillId));

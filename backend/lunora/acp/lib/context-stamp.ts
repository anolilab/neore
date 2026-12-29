/**
 * The stamp a session keeps of the guidance its agent was handed (`acpSessions.contextStamp`, `persistentStreams.contextStamp`):
 * `skillsToken|projectUpdatedAt|projectId|own`, the first field followed by `+digest` while the sender chose the skills of the project,
 * the last by `+revision:level` while the project's team notes reach the sender. Written by `host-context-send.ts` and read back, for the
 * project alone, where a queued send is claimed (`devices/functions.ts`), so the two cannot drift apart. The token is a random id and
 * never holds the separator.
 */
const SEPARATOR = "|";

export const contextStampOf = (parts: {
    generation: string;
    notes?: string;
    owns: boolean;
    projectId: string;
    projectUpdatedAt: number;
    skills?: string;
}): string => {
    const rights = parts.owns ? "own" : "read";

    return [
        parts.skills === undefined ? parts.generation : `${parts.generation}+${parts.skills}`,
        String(parts.projectUpdatedAt),
        parts.projectId,
        parts.notes === undefined ? rights : `${rights}+${parts.notes}`,
    ].join(SEPARATOR);
};

/** The project the guidance was read from, `""` for none; `undefined` for a stamp that is not one. */
export const projectOfContextStamp = (stamp: string): string | undefined => {
    const fields = stamp.split(SEPARATOR);

    return fields.length === 4 ? fields[2] : undefined;
};

/**
 * The stamp a session keeps of the guidance its agent was handed (`acpSessions.contextStamp`, `persistentStreams.contextStamp`):
 * `skillsToken|projectUpdatedAt|projectId|own`. Written by `host-context-send.ts` and read back, for the project alone, where a queued
 * send is claimed (`devices/functions.ts`), so the two cannot drift apart. The token is a random id and never holds the separator.
 */
const SEPARATOR = "|";

export const contextStampOf = (parts: { generation: string; owns: boolean; projectId: string; projectUpdatedAt: number }): string =>
    [parts.generation, String(parts.projectUpdatedAt), parts.projectId, parts.owns ? "own" : "read"].join(SEPARATOR);

/** The project the guidance was read from, `""` for none; `undefined` for a stamp that is not one. */
export const projectOfContextStamp = (stamp: string): string | undefined => {
    const fields = stamp.split(SEPARATOR);

    return fields.length === 4 ? fields[2] : undefined;
};

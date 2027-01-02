/**
 * The notes of a reply that are for the person it was written for, and for nobody else who reads the chat. Each is stored under
 * `providerMetadata.neore` (`key`) and shown on the UI message (`field`). A new note of that kind goes in this list: every reader drops what it names
 * (`rowsForViewer`, the organization reader's projection, the parts of a message). No runtime imports: the browser reads it too.
 */
export const OWNER_NOTES = [
    // The connectors to sign in to again (`connector-state-shape.ts`).
    { field: "connectorStates", key: "connectorState" },
    // The commands a coding agent ran as checks (`acp/lib/reply-check.ts`).
    { field: "hostCheck", key: "hostCheck" },
    // How many steps a coding agent's turn took (`acp/lib/reply-steps.ts`).
    { field: "hostSteps", key: "hostSteps" },
    // How many helpers a coding agent's turn started, how they came out and how long they ran (`acp/lib/reply-helpers.ts`).
    { field: "hostHelpers", key: "hostHelpers" },
] as const;

export const OWNER_NOTE_KEYS: ReadonlyArray<string> = OWNER_NOTES.map(({ key }) => key);

export const OWNER_NOTE_FIELDS = OWNER_NOTES.map(({ field }) => field);

/**
 * Keys of `neore` that replies saved once and that nobody is sent, their owner included: what a coding agent's own helpers wrote, thought and ran.
 * No new reply stores it and `drop-helper-transcripts` removes it from the stored ones; until that has reached a row, reads drop it.
 */
export const RETIRED_REPLY_KEYS: ReadonlyArray<string> = ["subagentTranscripts"];

/** `providerMetadata` without these keys of `neore`, whatever they hold; itself where it has none of them. */
export const withoutNeoreKeys = <T>(providerMetadata: T, keys: ReadonlyArray<string>): T => {
    const neore = (providerMetadata as { neore?: Record<string, unknown> } | null | undefined)?.neore;

    if (typeof neore !== "object" || neore === null || keys.every((key) => !(key in neore))) {
        return providerMetadata;
    }

    const rest = Object.fromEntries(Object.entries(neore).filter(([key]) => !keys.includes(key)));

    return { ...providerMetadata, neore: rest };
};

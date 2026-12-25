/**
 * The "continued on its own" divider: where a coding agent on a computer began a turn itself, between two prompts (`acp/lib/own-turn.ts`). Read
 * without the validators or the database, so the browser can read it too. It is one `system` row with no text, in the place a prompt has in other
 * turns, so no model is ever shown it (`docsToModelMessages` drops empty rows) and nobody is said to have typed it.
 */

/** The `providerMetadata` key that marks a row as the start of such a turn. */
export const OWN_TURN_KEY = "neoreOwnTurn";

export interface OwnTurnPart {
    /** The agent's name as the computer reported it when the session opened. */
    agentLabel: string;
}

/** The part a row carries when an agent's own turn begins there, else `undefined`. */
export const ownTurnOf = (row: { providerMetadata?: unknown }): OwnTurnPart | undefined => {
    const stored = (row.providerMetadata as Record<string, unknown> | null | undefined)?.[OWN_TURN_KEY];

    if (typeof stored !== "object" || stored === null) {
        return undefined;
    }

    const { agentLabel } = stored as { agentLabel?: unknown };

    return typeof agentLabel === "string" ? { agentLabel } : undefined;
};

/**
 * Whether `row` is such a divider and not a message that carries the marker: the canonical row is an empty system row.
 */
export const isOwnTurnRow = (row: { message?: unknown; providerMetadata?: unknown }): boolean => {
    const message = row.message as { content?: unknown; role?: unknown } | null | undefined;

    return message?.role === "system" && message.content === "" && ownTurnOf(row) !== undefined;
};

/** The message and metadata the divider is stored with. */
export const ownTurnRowContent = ({
    agentLabel,
}: OwnTurnPart): { message: { content: string; role: "system" }; providerMetadata: Record<string, { agentLabel: string }> } => {
    return { message: { content: "", role: "system" }, providerMetadata: { [OWN_TURN_KEY]: { agentLabel } } };
};

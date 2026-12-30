/**
 * Why a coding agent's turn left the prompt without a whole answer although nothing broke: a fixed word, never the agent's text. The computer reports the
 * stop reasons of its protocol (`turn_end.stop`); `empty` (the turn ended normally and said nothing) and `lost` (the computer had to drop the answer) are
 * worked out by the backend (`reply.ts#hostStopOf`). Kept on the reply
 * (`providerMetadata.neore.hostStop`), and each client words it in its own languages. No imports: the UI message mapper reads it too.
 */
export type HostStop = "empty" | "lost" | "max_tokens" | "max_turn_requests" | "refusal";

/** What a reply says for a reader that does not know the word: an older client, the lead of a worker. */
export const HOST_STOP_TEXT: Readonly<Record<HostStop, string>> = {
    empty: "The agent ended its turn without an answer.",
    lost: "The agent's answer did not arrive: its computer could not reach Neore for too long.",
    max_tokens: "The agent stopped at its output limit, so its answer may be cut off.",
    max_turn_requests: "The agent stopped at its limit of steps for one message. Write to it to go on.",
    refusal: "The agent declined to go on with this message.",
};

/** What a computer reports of a turn whose prompt its agent never got: dropped while it waited, or its session never opened (`apps/desktop/src/acp/host-events.ts`). */
export const NOT_SENT = "not_sent";

/** The words a computer may report. Any other is read as none: a newer app's word must not cost the turn its end. */
const REPORTED: ReadonlyArray<HostStop> = ["max_tokens", "max_turn_requests", "refusal"];

export const reportedStopOf = (value: unknown): HostStop | undefined => REPORTED.find((word) => word === value);

/** The word a saved host reply carries. */
export const readHostStop = (providerMetadata: unknown): HostStop | undefined => {
    const neore = (providerMetadata as { neore?: { hostStop?: unknown; runtime?: unknown } } | undefined)?.neore;

    return neore?.runtime === "acp-host" && typeof neore.hostStop === "string" && Object.hasOwn(HOST_STOP_TEXT, neore.hostStop)
        ? (neore.hostStop as HostStop)
        : undefined;
};

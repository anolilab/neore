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

/** How a turn ended, as `turnFailureOf` needs it (`HostReplyReason`, `reply.ts`). */
type EndReason = "cancelled" | "failed" | "finished" | "interrupted" | "revoked" | "stopped" | "timeout";

/** Ends that cut a turn off from this side. Nobody can say how far the agent came. */
export const CUT_TEXT = {
    interrupted: "The agent was cut off when the computer restarted.",
    revoked: "The computer was removed, so the agent stopped.",
    timeout: "The agent stopped reporting and the turn timed out.",
} as const;

const STOPPED_WITH_ERROR = "The agent stopped with an error.";

/** Why a turn left no whole answer: a fixed word, and words for a reader who has no list of them. */
interface TurnFailure {
    /** {@link NOT_SENT} alone says that the agent never got the prompt, so it can be sent again. */
    code: Exclude<HostStop, "empty"> | keyof typeof CUT_TEXT | typeof NOT_SENT | "failed" | "usage_limit";
    message: string;
}

/**
 * Why a turn did not end with the agent's whole answer, or undefined when it did or the person stopped it. The one place that says it to whoever waits for the turn
 * and is no reader of the chat: the lead of a worker, with the computer's own words, and the caller with an API key, who gets the code alone. `hostStop` is the
 * word of the saved reply (`reply.ts#hostStopOf`). A turn that ended without a word (`empty`) did end. `neverSent` is known, never guessed (`finish.ts`).
 */
export const turnFailureOf = (
    { error, neverSent, reason, usageLimit }: { error?: string; neverSent?: boolean; reason: EndReason; usageLimit?: unknown },
    hostStop: HostStop | undefined,
): TurnFailure | undefined => {
    const said = error?.trim();

    switch (reason) {
        case "cancelled":
        case "stopped": {
            return undefined;
        }
        case "interrupted":
        case "revoked":
        case "timeout": {
            return { code: neverSent === true ? NOT_SENT : reason, message: CUT_TEXT[reason] };
        }
        default: {
            break;
        }
    }

    if (neverSent === true) {
        return { code: NOT_SENT, message: said || STOPPED_WITH_ERROR };
    }

    if (hostStop !== undefined && hostStop !== "empty") {
        // On a turn that finished, `error` is the computer's word about a lost answer and no other.
        return { code: hostStop, message: (reason === "finished" && hostStop !== "lost" ? undefined : said) || HOST_STOP_TEXT[hostStop] };
    }

    if (reason === "finished") {
        return undefined;
    }

    return { code: usageLimit === undefined ? "failed" : "usage_limit", message: said || STOPPED_WITH_ERROR };
};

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

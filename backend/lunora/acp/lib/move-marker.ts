import { LunoraError } from "lunorash/server";
import type { Infer } from "lunorash/server";

import type { Doc } from "../../_generated/dataModel";
import { DEVICE_CALL_DEADLINE_MS } from "../../devices/lib/constants";
import { omit } from "../../lib/collections";
import type { vMoveMarker, vMoveReason } from "../validators";

/**
 * The marker a move of a chat into its own worktree leaves on the chat's newest session (`acpSessions.move`), and the one rule every reader applies:
 * a `copying` or `ready` marker blocks the chat's other actions only while the clock is before its `until`. A move that nothing ended (a computer that
 * never answered, a job that never ran) therefore stops blocking by itself, even where no scheduled write has run yet; the scheduled `expireMove` only
 * makes that durable. Live queries do not re-run as time passes, so the stored state is never the whole answer: read it through {@link activeMove}.
 */
export type MoveMarker = Infer<typeof vMoveMarker>;
export type MoveReason = Infer<typeof vMoveReason>;

type Session = Pick<Doc<"acpSessions">, "move">;

/** The call's own deadline and a minute for the answer to land: past it a `copying` marker no longer blocks. */
export const MOVE_COPY_BOUND_MS = DEVICE_CALL_DEADLINE_MS + 60_000;

/** How long the switch-over job keeps trying while the chat or the computer is busy or offline, from the moment the computer answered. */
export const MOVE_SWITCH_RETRY_MS = 10 * 60_000;

/** Between two tries of the switch-over job. */
export const MOVE_SWITCH_STEP_MS = 15_000;

/** The retries and a margin: past it a `ready` marker no longer blocks. */
export const MOVE_READY_BOUND_MS = MOVE_SWITCH_RETRY_MS + 2 * 60_000;

/** How long a plan's list of paths may stay in its call's output after the computer answered; blanked sooner when acknowledged. */
export const MOVE_PLAN_KEEP_MS = 10 * 60_000;

/** `error.data.code` of the refusal a send-like action throws while a move is under way. */
const MOVING_CODE = "MOVING";

const MOVING_MESSAGE = "This chat is moving to its own worktree. Try again when it has finished.";

/** The marker while it still blocks: `copying` or `ready` and not past its bound. A `failed` marker, an expired one and none are `undefined`. */
export const activeMove = (session: Session | null | undefined, now: number): MoveMarker | undefined => {
    const marker = session?.move;

    if (marker === undefined || marker.state === "failed" || marker.until === undefined || now >= marker.until) {
        return undefined;
    }

    return marker;
};

/** The error a thrown refusal (a switch, `/clear`, a fork) carries: a conflict with its own code. */
export const movingError = (): LunoraError => new LunoraError("CONFLICT", MOVING_MESSAGE, { data: { code: MOVING_CODE, reason: "moving" } });

/** The marker as `failed` with its reason, without its bound: the same record, which only informs now. */
export const failedMarker = (marker: MoveMarker, reason: MoveReason): MoveMarker => {
    return { ...omit(marker, ["until"]), reason, state: "failed" };
};

/**
 * What the marker of an ending session becomes: a `copying` or `ready` marker is failed with `interrupted` (the chat's other actions are free again), a
 * `failed` one stays as it is. `undefined` when there is nothing to write.
 */
export const markerOfEndedSession = (session: Session): MoveMarker | undefined => {
    const marker = session.move;

    return marker === undefined || marker.state === "failed" ? undefined : failedMarker(marker, "interrupted");
};

/** The one fixed sentence that opens the handoff of a move: where the agent works now. The conversation, if there is one, follows it. */
export const MOVE_HANDOFF_SENTENCE =
    "You now work in a separate git worktree of the same repository. Paths from earlier in this chat may point to the old folder; use the current working folder.";

const SENTENCE_BREAK = /^\n\n/u;

/** The handoff a move stores on its divider: the sentence, then the carried conversation when the chat has one (a chat with no history gets the sentence only). */
export const moveHandoffOf = (carried: string): string => (carried === "" ? MOVE_HANDOFF_SENTENCE : `${MOVE_HANDOFF_SENTENCE}\n\n${carried}`);

/** The handoff of a move that did not happen: the sentence is no longer true, so it goes, and the conversation stays for the session that opens in the folder. */
export const withoutMoveSentence = (handoff: string | undefined): string | undefined => {
    if (handoff === undefined || !handoff.startsWith(MOVE_HANDOFF_SENTENCE)) {
        return handoff;
    }

    const rest = handoff.slice(MOVE_HANDOFF_SENTENCE.length).replace(SENTENCE_BREAK, "");

    return rest === "" ? undefined : rest;
};

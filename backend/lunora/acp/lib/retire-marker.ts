/**
 * The mark a chat carries once the person kept another chat of its run (`acpSessions.retire`, `acp/keep-one.ts`), and the one rule every reader applies. While it is
 * `running`, the chat's folder is about to go: no way of starting its agent again is open, whatever else its ended session says (`isReopenMarked`).
 */
import { LunoraError } from "lunorash/server";
import type { Infer } from "lunorash/server";

import type { Doc } from "../../_generated/dataModel";
import { DEVICE_CALL_DEADLINE_MS } from "../../devices/lib/constants";
import type { vRetireMarker, vRetireReason } from "../validators";

type Marked = Pick<Doc<"acpSessions">, "retire">;
export type RetireMarker = Infer<typeof vRetireMarker>;
export type RetireReason = Infer<typeof vRetireReason>;

/** The call's own deadline and a minute for the answer to land: past it a chat is no longer on its way out. The computer does nothing for a call whose time is over. */
const RETIRE_BOUND_MS = DEVICE_CALL_DEADLINE_MS + 60_000;

/** The marker as it reads now: one whose call can no longer answer did not get through. Live queries do not run again as time passes, so readers ask this. */
export const retireOf = (session: Marked, now: number): RetireMarker | undefined => {
    const marker = session.retire;

    return marker?.state === "running" && now >= marker.at + RETIRE_BOUND_MS ? { ...marker, reason: "timed_out", state: "stayed" } : marker;
};

/** Whether the chat is on its way out now: its agent is ended and its folder being removed. */
export const isGivenUpNow = (session: Marked | null | undefined, now: number): boolean => session != null && retireOf(session, now)?.state === "running";

/** `error.data.code`: the chat was given up for another one of its run, or is being now. */
export const GIVEN_UP_CODE = "GIVEN_UP";

/** What a switch, a `/clear` and a fork of such a chat are refused with. */
export const givenUpError = (): LunoraError =>
    new LunoraError("CONFLICT", "This chat is being ended, because another chat of its message was kept. Wait until that is done.", {
        data: { code: GIVEN_UP_CODE },
    });

/** The part of the marker the owner's clients are shown. */
export const retireViewOf = (session: Marked, now: number) => {
    const marker = retireOf(session, now);

    if (marker === undefined) {
        return {};
    }

    const { branch, commit, reason, state } = marker;

    return { retire: { state, ...(branch !== undefined && { branch }), ...(commit !== undefined && { commit }), ...(reason !== undefined && { reason }) } };
};

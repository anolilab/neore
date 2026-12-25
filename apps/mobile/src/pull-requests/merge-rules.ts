import type { MergeMethod } from "@neore/backend/source-control/types";
import { methodToUse } from "@neore/client-runtime";

import type { PullRequestSnapshot } from "./pull-requests-api";

/** Why the phone does not merge this pull request now. There is no way past a reason here: an override is made on the web or the host. */
export type MergeBlock
    = "baseUnknown"
        | "behind"
        | "blocked"
        | "checksFailing"
        | "checksPending"
        | "conflicting"
        | "draft"
        | "noMethod"
        | "reading"
        | "stack"
        | "stackUnread"
        | "stale"
        | "unknown"
        | "unread";

/**
 * Whether the pull request on screen may be merged, or why not. A check whose requirement the host withholds counts as required (the
 * server's rule), so an unknown never makes a merge look allowed. The host decides again when the merge is asked for.
 */
export const mergeBlock = ({ checks, info, merge }: PullRequestSnapshot, isStale: boolean): MergeBlock | undefined => {
    if (info.draft) {
        return "draft";
    }

    if (checks === undefined || merge === undefined) {
        return "reading";
    }

    if (checks.status !== "ok" || merge.status !== "ok") {
        return "unread";
    }

    const { methods, stack, state } = merge.value;

    // The server refuses to merge a stack whose listing it cannot trust, on the web too: only the host can.
    if (stack === "unreadable") {
        return "stackUnread";
    }

    // Merging one pull request of a stack lands every open one below it: the web lists them and asks for each. The phone does not.
    if (stack !== null) {
        return "stack";
    }

    if (state === "draft" || state === "conflicting") {
        return state;
    }

    const { rollup } = checks.value;

    if (rollup.state === "failing") {
        return "checksFailing";
    }

    if (rollup.state === "pending") {
        return "checksPending";
    }

    if (state !== "clean" && state !== "unstable") {
        return state;
    }

    if (methods.length === 0) {
        return "noMethod";
    }

    // The server holds the merge to the base commit that was seen; one the host never named cannot be held to.
    if (!info.baseSha) {
        return "baseUnknown";
    }

    return isStale ? "stale" : undefined;
};

/** How long the confirmation is on screen before it takes a press. Android reports it as shown when its fade starts, not when it ends. */
export const CONFIRM_AFTER_MS = 700;

/** The ways the repository allows, and the one to use: the person's choice while it is still allowed. */
export const mergeMethods = (snapshot: PullRequestSnapshot, chosen: MergeMethod | null): { allowed: ReadonlyArray<MergeMethod>; method: MergeMethod | null } => {
    const allowed = snapshot.merge?.status === "ok" ? snapshot.merge.value.methods : [];

    return { allowed, method: methodToUse(allowed, chosen) };
};

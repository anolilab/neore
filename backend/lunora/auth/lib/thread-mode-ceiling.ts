/**
 * An organization's ceiling on the permission mode of its members' chats (`maxThreadMode` in the policy document).
 *
 * The effective mode of a run is the lower of the stored (or default) mode and the ceiling, ranked supervised < auto < full. The
 * stored row is never rewritten: a run reads the clamp, so removing the policy brings the stored mode back. A mode that is only
 * COPIED (a branch, a switch, a bot's mode onto a new chat) is copied raw, and the run that later reads it clamps it.
 *
 * Fails closed: a policy that cannot be read, or a read that failed, is the lowest ceiling, `supervised`. No organization or no
 * policy is no ceiling, and a run with no organization reads nothing.
 */
import type { ThreadPermissionMode } from "../../chat/lib/thread-permission-mode";
import type { MaxThreadMode, PolicyState } from "./organization-policy";
import type { RunPolicy } from "./run-settings";

const RANK: Record<ThreadPermissionMode, number> = { auto: 1, full: 2, supervised: 0 };

/** The ceiling a run's policy sets, or `undefined` for none. A policy that cannot be read, or a failed lookup, is `supervised`. */
export const maxThreadModeOf = (policy: RunPolicy): MaxThreadMode | undefined => {
    if (policy.kind === "none") {
        return undefined;
    }

    return policy.kind === "policy" ? policy.policy.maxThreadMode : "supervised";
};

/** The ceiling a stored policy state sets: none for no row or no key, `supervised` for a document that no longer parses. */
export const maxThreadModeOfState = (state: PolicyState): MaxThreadMode | undefined => {
    if (state.kind === "unreadable") {
        return "supervised";
    }

    return state.kind === "policy" ? state.policy.maxThreadMode : undefined;
};

/** Whether `mode` ranks above the ceiling. No ceiling forbids nothing. */
export const modeAboveCeiling = (mode: ThreadPermissionMode, ceiling: MaxThreadMode | undefined): boolean =>
    ceiling !== undefined && RANK[mode] > RANK[ceiling];

/**
 * The mode a run uses: `stored` (`null`/`undefined` is the default, `auto`) held at the ceiling. Where the ceiling does not
 * change anything the stored value is returned as it is, so a run with no ceiling behaves exactly as before.
 */
export const clampThreadMode = (stored: ThreadPermissionMode | null | undefined, ceiling: MaxThreadMode | undefined): ThreadPermissionMode | null => {
    if (ceiling === undefined || RANK[stored ?? "auto"] <= RANK[ceiling]) {
        return stored ?? null;
    }

    return ceiling;
};

/**
 * Whether saving `mode` over `stored` (`undefined`: never set, so the default `auto`) is refused. Only a save that RAISES a mode above the
 * ceiling is: one that repeats the stored value or lowers it always goes through, so a mode stored before the ceiling can be brought down
 * to any mode (full to auto under a `supervised` ceiling included), and a save that changes nothing never trips on the ceiling. The same
 * rule for a thread's mode and for the default of new chats.
 */
export const refusesModeSave = (mode: ThreadPermissionMode, stored: ThreadPermissionMode | undefined, ceiling: MaxThreadMode | undefined): boolean =>
    modeAboveCeiling(mode, ceiling) && mode !== stored && RANK[mode] >= RANK[stored ?? "auto"];

export { MODE_ABOVE_CEILING_CODE } from "../../chat/lib/thread-permission-mode";

export const modeAboveCeilingMessage = (ceiling: MaxThreadMode): string =>
    `Your organization allows chats at most in ${ceiling} permission mode, so a broader mode cannot be set.`;

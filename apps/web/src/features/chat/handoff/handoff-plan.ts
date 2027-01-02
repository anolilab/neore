/**
 * The rules of taking a coding chat and its uncommitted work to another computer, kept apart from the dialog so they are tested without rendering it. Pure: no
 * query, no component. The backend's answers are read defensively, as a move's are (`../move/move-plan.ts`): a value this module does not know becomes the
 * generic one. A plan's paths live in component state only.
 */
import { isDeviceOnline } from "@neore/client-runtime";

import type { MoveChange, MoveTotals } from "@/features/chat/move/move-plan";
import { countOf, countsOf, rowOf } from "@/features/chat/move/move-plan";

/** The PostHog flag that shows all of this. Off: nothing is asked and nothing is shown. */
export const HANDOFF_FLAG = "handoff-carries-work";

export const HANDOFF_REASONS = [
    "archived",
    "branch_changed",
    "branch_unknown",
    "busy",
    "changed_since",
    "delete_failed",
    "different_repository",
    "failed",
    "fork_running",
    "interrupted",
    "key_codex_refused",
    "large_in_commits",
    "locked",
    "moving",
    "no_remote",
    "no_room",
    "not_a_repository",
    "not_found",
    "not_on_remote_yet",
    "nothing_to_carry",
    "offline",
    "organization",
    "other_chat_running",
    "outdated",
    "push_failed",
    "push_unknown",
    "remote_moved",
    "remote_unreachable",
    "remote_unsupported",
    "replaced",
    "secret_in_commits",
    "session_not_open",
    "switched_off",
    "target_model",
    "target_offline",
    "target_outdated",
    "target_unavailable",
    "temporary",
    "timed_out",
    "too_many_changes",
    "turn_running",
    "unsafe_state",
    "unsupported",
    "unsupported_platform",
    "work_running",
    "worktrees_off",
] as const;

export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export const handoffReasonOf = (value: unknown): HandoffReason =>
    typeof value === "string" && (HANDOFF_REASONS as ReadonlyArray<string>).includes(value) ? (value as HandoffReason) : "failed";

export type HandoffWhy =
    | "filtered"
    | "hard_linked"
    | "hidden"
    | "ignored"
    | "large_file"
    | "looks_secret"
    | "nested_repository"
    | "not_a_file"
    | "secret"
    | "submodule"
    | "too_large";

const WHYS: ReadonlySet<HandoffWhy> = new Set<HandoffWhy>([
    "filtered",
    "hard_linked",
    "hidden",
    "ignored",
    "large_file",
    "looks_secret",
    "nested_repository",
    "not_a_file",
    "secret",
    "submodule",
    "too_large",
]);

export interface HandoffRow {
    change: MoveChange;
    fate: "copied" | "stays";
    path: string;
    why?: HandoffWhy;
}

/** What the dialog keeps of a plan once it is read: in component state, nowhere else. */
export interface ShownHandoffPlan {
    commits: number;
    rows: HandoffRow[];
    token: string;
    totals: MoveTotals;
    unnamed: number;
}

type HandoffPlanOutcome = { kind: "cleared" } | { kind: "failed"; reason: HandoffReason } | { kind: "list"; plan: ShownHandoffPlan } | { kind: "waiting" };

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

/** What a `getHandoffPlan` read means for the dialog. */
export const handoffPlanOf = (read: unknown): HandoffPlanOutcome => {
    const record = recordOf(read);

    if (record === undefined || record.state === "waiting") {
        return { kind: "waiting" };
    }

    if (record.state === "failed") {
        return { kind: "failed", reason: handoffReasonOf(record.reason) };
    }

    const plan = recordOf(record.plan);

    if (record.state !== "ready" || plan === undefined || typeof plan.token !== "string" || !Array.isArray(plan.rows)) {
        return { kind: "cleared" };
    }

    const totals = recordOf(plan.totals);

    return {
        kind: "list",
        plan: {
            commits: countOf(plan.commits),
            rows: plan.rows.map((row: unknown) => rowOf(row, WHYS)).filter((row): row is HandoffRow => row !== undefined),
            token: plan.token,
            totals: { copied: countsOf(totals?.copied), stays: countsOf(totals?.stays) },
            unnamed: countOf(plan.unnamed),
        },
    };
};

/** An (agent, folder) pair of another computer the chat may go to. */
export interface HandoffTarget {
    agentKey: string;
    agentLabel: string;
    computer: string;
    deviceId: string;
    folderId: string;
    folderLabel: string;
    /** Its folder is one of the repository the chat works in, as both computers reported it. Only then can the work go along. */
    sameRepository: boolean;
}

interface OfferingDevice {
    _id: string;
    acpOffers?: { agentKey: string; agentLabel: string; folderId: string; folderLabel: string; repoKey?: string }[];
    lastSeenAt?: number;
    name: string;
    updateRequired?: boolean;
}

/** The pairs of the person's other computers that are online now, the ones with the chat's own repository first. The computers keep their order otherwise. */
export const handoffTargetsOf = (
    devices: ReadonlyArray<OfferingDevice>,
    session: { deviceId?: string; folderId?: string } | null | undefined,
    now: number,
): HandoffTarget[] => {
    const source = devices.find((device) => device._id === session?.deviceId)?.acpOffers?.find((offer) => offer.folderId === session?.folderId);
    const targets = devices
        .filter((device) => device._id !== session?.deviceId && device.updateRequired !== true && isDeviceOnline(device.lastSeenAt, now))
        .flatMap((device) =>
            (device.acpOffers ?? []).map(({ agentKey, agentLabel, folderId, folderLabel, repoKey }) => {
                return {
                    agentKey,
                    agentLabel,
                    computer: device.name,
                    deviceId: device._id,
                    folderId,
                    folderLabel,
                    sameRepository: repoKey !== undefined && repoKey === source?.repoKey,
                };
            }),
        );

    return [...targets.filter((target) => target.sameRepository), ...targets.filter((target) => !target.sameRepository)];
};

/** Reasons that asking again for the same target cannot change: the person goes on without the files, or picks another. */
const FINAL_REASONS: ReadonlySet<HandoffReason> = new Set<HandoffReason>([
    "archived",
    "different_repository",
    "not_found",
    "organization",
    "switched_off",
    "temporary",
    "unsupported",
    "unsupported_platform",
]);

export const canAskAgain = (reason: HandoffReason): boolean => !FINAL_REASONS.has(reason);

/** What the dialog says of a confirmed handoff, read from its own row and, once the chat has switched, from the new session. `saved`: whether the branch is on the remote all the same. */
type HandoffStage =
    | { kind: "done" }
    | { kind: "failed"; reason: HandoffReason; saved: "maybe" | "no" | "yes" }
    | { kind: "saving" }
    | { kind: "starting" }
    | { kind: "unopened" };

/**
 * Where the handoff of this request stands. A row of another request is an earlier handoff's and says nothing (the live read may trail the accepted call). The
 * new session is looked at only for the one thing the row does not say: that it ended before its agent opened.
 */
export const handoffStageOf = (work: unknown, session: unknown, input: { deviceId: string; requestId: string }): HandoffStage => {
    const row = recordOf(work);

    if (row?.requestId !== input.requestId || row.state === "planned") {
        return { kind: "saving" };
    }

    if (row.state === "failed") {
        const saved = row.maybe === true ? "maybe" : "yes";

        return { kind: "failed", reason: handoffReasonOf(row.reason), saved: row.onRemote === true ? saved : "no" };
    }

    if (row.state === "captured") {
        const newest = recordOf(session);

        return newest?.deviceId === input.deviceId && newest.status === "ended" ? { kind: "unopened" } : { kind: "starting" };
    }

    return { kind: "done" };
};

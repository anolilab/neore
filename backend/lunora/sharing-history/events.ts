/**
 * The kinds of the sharing history. The column in `schema.ts` spells the same list out (codegen reads columns only as written);
 * `events.test.ts` pins the two together.
 */
export const SHARING_EVENT_KINDS = [
    "thread.made_public",
    "thread.made_private",
    "thread.snapshot_created",
    "thread.snapshot_revoked",
    "thread.org_shared",
    "thread.org_unshared",
    "thread.invited",
    "thread.invite_revoked",
    "thread.invite_accepted",
    "thread.access_changed",
    "thread.access_removed",
    "skill.shared",
    "skill.unshared",
    "skill.access_changed",
    "skill.edited_by_other",
    "ruleFile.access_changed",
    "proposal.requested",
    "proposal.accepted",
    "proposal.rejected",
    "proposal.withdrawn",
    "proposal.stale",
    "proposal.expired",
] as const;

export type SharingEventKind = (typeof SHARING_EVENT_KINDS)[number];

export const SHARING_ITEM_KINDS = ["thread", "skill", "ruleFile"] as const;

export type SharingItemKind = (typeof SHARING_ITEM_KINDS)[number];

/** The actor of an end nobody chose (a lock, a trash, a delete, a refile): a fixed word, never an account. */
export const SYSTEM_ACTOR = "system";

/** 12 months: the history keeps a row this long, then the daily sweep deletes it (`sharing-history/retention.ts`). */
export const SHARING_EVENT_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

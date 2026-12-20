/**
 * What one chat of a collection shows, from the most urgent to none. The caller derives it as the chat's own row does: archived and
 * snoozed are `none`, a locked chat is `idle` whatever it holds, a run in flight is `working` even when it also asks.
 */
export type MemberState = "needsYou" | "failed" | "working" | "unread" | "idle" | "none";

export const COLLECTION_STATE_RANK: Record<MemberState, number> = { failed: 4, idle: 1, needsYou: 5, none: 0, unread: 2, working: 3 };

/** The most urgent state among a collection's chats, `none` when it has none. */
export const collectionStatusOf = (members: ReadonlyArray<MemberState>): MemberState => {
    let status: MemberState = "none";

    for (const member of members) {
        if (COLLECTION_STATE_RANK[member] > COLLECTION_STATE_RANK[status]) {
            status = member;
        }
    }

    return status;
};

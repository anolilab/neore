import { api } from "@neore/backend/api";

import { ago, DAY, HOUR } from "../clock";
import { lunora, lunoraError, onStoryReset } from "../lunora";
import type { LunoraFixture } from "../lunora";

type InviteRow = ReturnType<typeof inviteRow>;

const inviteRow = (threadId: string, ownerName: string, extra: { lastActivityAt?: number; permission?: "admin" | "read" | "write"; title?: string }) => {
    return {
        ...extra,
        owner: { name: ownerName },
        ownerId: `owner_${threadId}`,
        permission: extra.permission ?? ("write" as const),
        threadId,
        via: "invite" as const,
    };
};

/** Chats other people invited the caller to: one that can be edited, one that cannot, and one with no card yet (the fallback title). */
export const INVITED = [
    inviteRow("shared-edit", "Grace Hopper", { lastActivityAt: ago(2 * HOUR), permission: "write", title: "Quarterly planning notes" }),
    inviteRow("shared-view", "Katherine Johnson", {
        lastActivityAt: ago(3 * DAY),
        permission: "read",
        title: "Orbital insertion walkthrough: every burn, every margin, and the three alternatives we dropped",
    }),
    inviteRow("shared-bare", "Margaret Hamilton", { permission: "read" }),
] satisfies InviteRow[];

/** Chats other members shared with the active organization: always read-only. */
export const ORGANIZATION_SHARED = [
    {
        lastActivityAt: ago(5 * HOUR),
        owner: { name: "Alan Turing" },
        ownerId: "owner_org-one",
        permission: "read" as const,
        threadId: "org-one",
        title: "Onboarding checklist",
        via: "organization" as const,
    },
    {
        lastActivityAt: ago(DAY),
        owner: { name: "Barbara Liskov" },
        ownerId: "owner_org-two",
        permission: "read" as const,
        threadId: "org-two",
        title: "Release retro",
        via: "organization" as const,
    },
];

const page = <Row>(rows: Row[]) => {
    return { continueCursor: null, isDone: true, page: rows };
};

/**
 * The two lists behind the Shared view, and the chat read that opening a row makes. `refused: true` answers that read as a chat no
 * longer shared, and holds every read of the lists after the first: the page shows the state between the refusal and the new lists.
 */
export const sharedFixtures = ({
    invited = INVITED,
    organization = ORGANIZATION_SHARED,
    refused = false,
}: {
    invited?: InviteRow[];
    organization?: typeof ORGANIZATION_SHARED;
    refused?: boolean;
} = {}): LunoraFixture[] => {
    const reads = { invited: 0, organization: 0 };

    onStoryReset(() => {
        reads.invited = 0;
        reads.organization = 0;
    });

    // A read that never answers: the list on screen stays the one that was read first.
    const held = async <Result>(): Promise<Result> => await new Promise<Result>(() => {});

    return [
        {
            ...lunora(api.chat.sharing.listThreadsSharedWithMe, async () => {
                reads.invited += 1;

                return refused && reads.invited > 1 ? await held() : page(invited);
            }),
            // A held read is not in flight for `lunoraIdle`: it never answers, and the idle wait must not wait on it.
            pending: () => refused && reads.invited >= 1,
        },
        {
            ...lunora(api.chat.sharing.listOrganizationSharedThreads, async () => {
                reads.organization += 1;

                return refused && reads.organization > 1 ? await held() : page(organization);
            }),
            pending: () => refused && reads.organization >= 1,
        },
        refused
            ? lunoraError(api.chat.sharing.getThreadAccess, "FORBIDDEN", "Access denied", 403)
            : lunora(api.chat.sharing.getThreadAccess, { isOwner: false, isPublic: false, permission: "read", users: [] }),
    ];
};

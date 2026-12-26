import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";

export type SharedItemsPage = ReturnOf<typeof api.shared_items.functions.listSharedItems>;
export type SharedItem = SharedItemsPage["page"][number];
export type SharedItemKind = SharedItem["kind"];

/** Who can reach a share, widest first: the headings of the list, in order. */
const SHARE_GROUPS = ["anyone", "organization", "people", "invites"] as const;

type ShareGroup = (typeof SHARE_GROUPS)[number];

export const GROUP_LABELS: Record<ShareGroup, MessageDescriptor> = {
    anyone: msg`Anyone with the link, or everyone`,
    invites: msg`Invites not used yet`,
    organization: msg`Everyone in an organization`,
    people: msg`People you gave access`,
};

export const KIND_LABELS: Record<SharedItemKind, MessageDescriptor> = {
    chat_guest_link: msg`Chat: guest link`,
    chat_invite: msg`Chat: invite`,
    chat_organization: msg`Chat: shared with an organization`,
    chat_person: msg`Chat: a person's access`,
    chat_public: msg`Chat: public link`,
    chat_snapshot: msg`Chat: snapshot link`,
    knowledge_collection: msg`Knowledge collection`,
    page_invite: msg`Page: invite link`,
    page_person: msg`Page: a person's access`,
    page_public: msg`Page: public link`,
    skill: msg`Skill`,
    workflow_public: msg`Workflow: in the gallery`,
};

/** What ending a share of each kind does, said before it is done. */
export const REVOKE_EFFECTS: Record<SharedItemKind, MessageDescriptor> = {
    chat_guest_link: msg`The guest can no longer open the link or leave a message.`,
    chat_invite: msg`The invite can no longer be used.`,
    chat_organization: msg`Members can no longer read this chat. People you invited keep their access.`,
    chat_person: msg`This person's own access ends. They can still open the chat if it is also shared by a public link or with their organization.`,
    chat_public: msg`The link stops working for everyone. Sharing the chat again makes a new link.`,
    chat_snapshot: msg`The snapshot link stops working for everyone. It cannot be brought back.`,
    knowledge_collection: msg`Members can no longer read its files, and their chats stop using them.`,
    page_invite: msg`The invite link can no longer be used.`,
    page_person: msg`This person's own access ends. They can still read the page if it also has a public link.`,
    page_public: msg`The link stops working for everyone. Publishing the page again makes a new link.`,
    skill: msg`Only you can find and use this skill from now on. Copies others already made stay theirs.`,
    workflow_public: msg`The workflow leaves the gallery and its link stops working. Copies others already made stay theirs. Publishing it again brings back the same link.`,
};

/** The words for the access a share gives. */
export const PERMISSION_LABELS: Readonly<Record<string, MessageDescriptor>> = {
    admin: msg`Admin`,
    comment: msg`Can comment`,
    read: msg`Read Only`,
    write: msg`Read & Write`,
};

const PEOPLE: ReadonlySet<SharedItemKind> = new Set<SharedItemKind>(["chat_person", "page_person"]);
const INVITES: ReadonlySet<SharedItemKind> = new Set<SharedItemKind>(["chat_invite", "page_invite"]);

const groupOf = (item: Pick<SharedItem, "audience" | "kind">): ShareGroup => {
    if (PEOPLE.has(item.kind)) {
        return "people";
    }

    if (INVITES.has(item.kind)) {
        return "invites";
    }

    return item.kind === "chat_organization" || item.audience === "organization" ? "organization" : "anyone";
};

/** One share, whichever list it came from: a person can have access to a chat they were also invited to again. */
export const shareKey = (item: Pick<SharedItem, "itemId" | "kind" | "shareId">): string => `${item.kind}:${item.itemId}:${item.shareId}`;

/** The shares under their headings, the newest first. One with no time (a public link does not record one) stands last. */
export const groupShares = (items: ReadonlyArray<SharedItem>): { group: ShareGroup; items: SharedItem[] }[] =>
    SHARE_GROUPS.map((group) => {
        return { group, items: items.filter((item) => groupOf(item) === group).toSorted((a, b) => (b.sharedAt ?? 0) - (a.sharedAt ?? 0)) };
    }).filter(({ items: shares }) => shares.length > 0);

/** A guard against a list that never ends: far more pages than the limits on sharing allow. */
const MAX_PAGES = 100;

export interface SharedItemsRead {
    /** The read stopped at the guard, with more to read: such a list is never shown as whole. */
    isIncomplete: boolean;
    items: SharedItem[];
    organizationNames: Readonly<Record<string, string>>;
}

/** Every page of the list. A page can be empty with more behind it, so only the cursor says when it ends. */
export const readSharedItems = async (readPage: (cursor: string | null) => Promise<SharedItemsPage>): Promise<SharedItemsRead> => {
    // By share: a row added while the pages are read can move another onto the next one.
    const items = new Map<string, SharedItem>();
    const organizationNames: Record<string, string> = {};
    let cursor: string | null = null;

    for (let page = 0; page < MAX_PAGES; page += 1) {
        // Each page depends on the cursor the one before returned.
        const answer: SharedItemsPage = await readPage(cursor);

        for (const item of answer.page) {
            items.set(shareKey(item), item);
        }

        for (const { id, name } of answer.organizations) {
            organizationNames[id] = name;
        }

        cursor = answer.continueCursor;

        if (cursor === null) {
            return { isIncomplete: false, items: [...items.values()], organizationNames };
        }
    }

    return { isIncomplete: true, items: [...items.values()], organizationNames };
};

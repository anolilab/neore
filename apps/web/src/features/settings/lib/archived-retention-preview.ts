import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";

type ChatsPage = ReturnOf<typeof api.chat.archive_retention.previewArchivedRetention>;
type MembersPage = ReturnOf<typeof api.chat.archive_retention.previewOrganizationArchivedRetention>;

/** Titles the confirm step lists. The number above them always counts every chat. */
export const MAX_SHOWN_TITLES = 50;

/** What a window would delete now. */
export interface RetentionPreview {
    /** False when a part could not be counted: the number is then a minimum. */
    complete: boolean;
    count: number;
    /** Locked chats among them: counted, never titled. */
    locked: number;
    titles: { threadId: string; title?: string }[];
}

/** The person's own archive, every page of it. A page that fails rejects the lot: a number that is too low must not be confirmed. */
export const countOwnArchivedChats = async (readPage: (cursor: string | undefined) => Promise<ChatsPage>): Promise<RetentionPreview> => {
    const preview: RetentionPreview = { complete: true, count: 0, locked: 0, titles: [] };
    let cursor: string | undefined;
    let isDone = false;

    while (!isDone) {
        const page = await readPage(cursor);

        preview.count += page.count;
        preview.locked += page.locked;
        preview.titles.push(...page.titles.slice(0, MAX_SHOWN_TITLES - preview.titles.length));
        isDone = page.isDone || page.continueCursor === null;
        cursor = page.continueCursor ?? undefined;
    }

    return preview;
};

/** An organization's archived chats over all its members: a number, and whether every member could be counted. */
export const countOrganizationArchivedChats = async (readPage: (page: number) => Promise<MembersPage>): Promise<RetentionPreview> => {
    const preview: RetentionPreview = { complete: true, count: 0, locked: 0, titles: [] };
    let next: number | undefined = 0;

    while (next !== undefined) {
        const page: MembersPage = await readPage(next);

        preview.count += page.count;
        preview.complete &&= !page.incomplete;
        next = page.nextPage;
    }

    return preview;
};

import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";

/** The slice of the client this uses, so tests can fake it. */
export type SearchClient = Pick<LunoraClient, "query">;

export interface FoundChat {
    id: string;
    isArchived: boolean;
    title: string;
}

/** The first matches only: a search with more is narrowed by typing on, not by scrolling. */
const MAX_RESULTS = 50;

/** The person's chats whose title or summary matches, best first. The server never matches a locked chat. */
export const searchChats = async (client: SearchClient, query: string): Promise<FoundChat[]> => {
    const { page } = await client.query(api.chat.functions.searchThreads, {
        includeLinkedPullRequests: true,
        // eslint-disable-next-line unicorn/no-null -- the server's pagination options take `null` for "from the start"
        paginationOpts: { cursor: null, numItems: MAX_RESULTS },
        searchQuery: query,
    });

    return page
        // A chat whose delete has started is gone for the person already.
        .filter((thread) => thread.deletingAt === undefined || thread.deletingAt === null)
        .map((thread) => {
            // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
            return { id: thread._id, isArchived: thread.status === "archived", title: thread.title ?? "" };
        });
};

import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";

/** The slice of the client this uses, so tests can fake it. */
export type SearchClient = Pick<LunoraClient, "query">;

export interface FoundChat {
    id: string;
    isArchived: boolean;
    /** The pull request or issue the query names, for a chat found by its link and not by its title. */
    reference?: string;
    title: string;
}

export interface FoundChats {
    chats: FoundChat[];
    /** The server had more matches than it was asked for. */
    isCut: boolean;
}

/** The first matches only: a search with more is narrowed by typing on, not by scrolling. */
const MAX_RESULTS = 50;

/**
 * The person's chats whose title or summary matches, or that are linked to the pull request or issue the query names, best first. The
 * server never matches a locked chat.
 */
export const searchChats = async (client: SearchClient, query: string): Promise<FoundChats> => {
    const { isDone, page } = await client.query(api.chat.functions.searchThreads, {
        includeLinkedPullRequests: true,
        // eslint-disable-next-line unicorn/no-null -- the server's pagination options take `null` for "from the start"
        paginationOpts: { cursor: null, numItems: MAX_RESULTS },
        searchQuery: query,
    });

    const chats = page
        // A chat whose delete has started is gone for the person already.
        .filter((thread) => thread.deletingAt === undefined || thread.deletingAt === null)
        .map((thread): FoundChat => {
            const pullRequest = thread.linkedPullRequest;
            const reference = pullRequest ? `${pullRequest.repository}#${String(pullRequest.number)}` : thread.linkedIssue;

            return {
                // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
                id: thread._id,
                isArchived: thread.status === "archived",
                title: thread.title ?? "",
                ...reference !== undefined && { reference },
            };
        });

    return { chats, isCut: !isDone };
};

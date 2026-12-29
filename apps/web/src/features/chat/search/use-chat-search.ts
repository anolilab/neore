import { keepPreviousData, skipToken, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { useAuthActiveOrganization } from "@/features/auth/hooks/use-auth-session";
import { THREAD_LIST_PAGINATION_OPTS } from "@/features/chat/core/constants/query-options";
import useDebouncedValue from "@/hooks/use-debounced-value";
import { useCRPC } from "@/lib/lunora/crpc";

/** How long typing pauses before the server is asked: one search per pause, not one per keystroke. */
export const SEARCH_DEBOUNCE_MS = 250;

/** How long an answer stands when the same words are searched again. */
const STALE_MS = 30_000;

const isClearedQuery = (query: string): boolean => query === "";

export interface FoundMessage {
    _id: string;
    order: number;
    stepOrder: number;
    text: string;
}

export interface FoundChat {
    _id: string;
    archived: boolean;
    createdAt: number;
    lastReplyAt?: number;
    lastUserMessageAt?: number;
    /** The pull request or issue the search named, when the chat is linked to it: `#12` or a tracker's own `ENG-12`, and where it is. */
    linked?: { name: string; where: string };
    /** The messages that match, best first. Empty for a chat found by its title or summary. */
    messages: FoundMessage[];
    projectId?: string;
    title: string;
}

interface Part {
    chats: FoundChat[];
    /** The server has more than this. */
    hasMore: boolean;
    isError: boolean;
    /** No answer yet to any search. */
    isPending: boolean;
}

export interface ChatSearch {
    /** Chats whose title or summary matches, or that are linked to the pull request or issue the search names. */
    chats: Part;
    /** An answer to what is typed now is on its way; the last one stays on screen. */
    isLoading: boolean;
    messages: Part;
    retry: () => void;
    /** The search the messages on screen answer, which their excerpts are cut around. */
    shownQuery: string;
}

interface ServerChat {
    _creationTime: number;
    _id: string;
    createdAt?: number;
    lastReplyAt?: number;
    lastUserMessageAt?: number;
    linkedIssue?: string;
    linkedPullRequest?: { number: number; repository: string };
    projectId?: string;
    relevantMessages?: { _id: string; order: number; stepOrder: number; text?: string }[];
    status?: string;
    title?: string;
}

const linkOf = ({ linkedIssue, linkedPullRequest }: ServerChat): FoundChat["linked"] => {
    if (linkedPullRequest) {
        return { name: `#${String(linkedPullRequest.number)}`, where: linkedPullRequest.repository };
    }

    return linkedIssue === undefined ? undefined : { name: linkedIssue.slice(Math.max(linkedIssue.lastIndexOf("#"), 0)), where: linkedIssue };
};

const toFoundChat = (chat: ServerChat): FoundChat => {
    return {
        _id: chat._id,
        archived: chat.status === "archived",
        createdAt: chat.createdAt ?? chat._creationTime,
        lastReplyAt: chat.lastReplyAt,
        lastUserMessageAt: chat.lastUserMessageAt,
        linked: linkOf(chat),
        messages: (chat.relevantMessages ?? []).flatMap(({ _id, order, stepOrder, text }) => (text?.trim() ? [{ _id, order, stepOrder, text }] : [])),
        projectId: chat.projectId,
        title: chat.title ?? "",
    };
};

/** What the server is asked for a search field's text. Kept where the field lives, so the first letter waits for the pause too. */
export const useAskedQuery = (query: string): string => useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS, isClearedQuery);

/**
 * One search over the person's chats: titles and summaries, and the text of the messages, both asked at once. Each answer stays until the next one
 * is there, so the results never empty while someone types on. Not live: a search belongs to the moment it is made. Mount it once per organization
 * (`key`): titles are searched per organization, and one's answer must not show in another.
 */
export const useChatSearch = (query: string, asked: string): ChatSearch => {
    const crpc = useCRPC();
    const { data: activeOrganization } = useAuthActiveOrganization();
    const organizationId = activeOrganization?.id ?? null;
    const settings = { placeholderData: keepPreviousData, staleTime: STALE_MS } as const;
    const titles = useQuery({
        ...crpc.chat.functions.searchThreads.queryOptions(
            asked === "" ? skipToken : { includeLinkedPullRequests: true, organizationId, paginationOpts: THREAD_LIST_PAGINATION_OPTS, searchQuery: asked },
            { live: false },
        ),
        ...settings,
    });
    const texts = useQuery({
        ...crpc.chat.functions.searchMessages.queryOptions(asked === "" ? skipToken : { paginationOpts: THREAD_LIST_PAGINATION_OPTS, searchQuery: asked }, {
            live: false,
        }),
        ...settings,
    });
    const [shownQuery, setShownQuery] = useState(asked);

    // Adjusted during render, so the excerpts and the words they are cut around change together.
    if (texts.data !== undefined && !texts.isPlaceholderData && shownQuery !== asked) {
        setShownQuery(asked);
    }

    const chats = useMemo(() => ((titles.data?.page ?? []) as unknown as ServerChat[]).map((chat) => toFoundChat(chat)), [titles.data]);
    const messages = useMemo(
        () => ((texts.data?.page ?? []) as unknown as ServerChat[]).map((chat) => toFoundChat(chat)).filter((chat) => chat.messages.length > 0),
        [texts.data],
    );

    return {
        chats: { chats, hasMore: titles.data?.isDone === false, isError: titles.isError, isPending: titles.isPending },
        isLoading: query.trim() !== asked || titles.isFetching || texts.isFetching,
        messages: { chats: messages, hasMore: texts.data?.isDone === false, isError: texts.isError, isPending: texts.isPending },
        retry: () => {
            void titles.refetch();
            void texts.refetch();
        },
        shownQuery,
    };
};

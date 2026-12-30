import { plural } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import { ArchiveIcon, ArrowElbowDownRightIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { FC, MouseEvent, ReactNode } from "react";
import { useMemo, useState } from "react";

import { carriesFileQuote } from "@/features/chat/files/file-quote";
import { scrollToMessage } from "@/features/chat/thread/message-list";
import { useFormatElapsed } from "@/features/chat/thread-list/hooks/use-format-elapsed";
import useMinuteClock from "@/features/chat/thread-list/hooks/use-minute-clock";
import { describeElapsed, lastActivityAt } from "@/features/chat/thread-list/lib/elapsed";
import { recordCurrentSearch } from "@/features/chat/thread-list/lib/recent-searches";
import { buildMatchSnippet } from "@/features/chat/thread-list/utilities";
import { useProjects } from "@/features/projects/hooks/use-projects";

import Highlight from "./highlight";
import { walkResults } from "./result-focus";
import type { FoundChat, FoundMessage } from "./use-chat-search";
import { useChatSearch } from "./use-chat-search";

/** Enough of one chat's matches to tell what it says, without it filling the screen. */
const MATCHES_SHOWN = 3;

/** How much of a message is shown on each side of the match. */
const SNIPPET_RADIUS = 90;

type Filter = "all" | "chats" | "messages";

const RESULT =
    "web:hover:bg-surface-row-hover focus-visible:ring-ring focus-visible:bg-surface-row-hover block rounded-[10px] px-3 py-2 outline-none focus-visible:ring-2 any-pointer-coarse:py-2.5";

/** A click that opens a new tab or window leaves the search as it is. */
const opensElsewhere = (event: MouseEvent): boolean => event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0;

interface RowProperties {
    chat: FoundChat;
    onOpen: (event: MouseEvent) => void;
    projectTitle?: string;
    query: string;
    time: string;
}

const ChatRow: FC<RowProperties> = ({ chat, onOpen, projectTitle, query, time }) => {
    const { t } = useLingui();

    return (
        <Link className={RESULT} data-search-result="" onClick={onOpen} params={{ threadId: chat._id }} search={{}} to="/chat/$threadId">
            <span className="flex items-baseline gap-3">
                <span className="min-w-0 flex-1 truncate text-sm any-pointer-coarse:text-base">
                    <Highlight query={query} text={chat.title || t`New Chat`} />
                </span>
                {chat.linked !== undefined && (
                    <span className="text-muted-foreground shrink-0 text-xs" title={chat.linked.where}>
                        {chat.linked.name}
                        {/* The same number in two repositories is told apart. */}
                        <span className="sr-only"> {chat.linked.where}</span>
                    </span>
                )}
                <time className="text-muted-foreground shrink-0 text-xs tabular-nums" dateTime={new Date(lastActivityAt(chat)).toISOString()}>
                    {time}
                </time>
            </span>
            {(projectTitle !== undefined || chat.archived) && (
                <span className="text-muted-foreground mt-0.5 flex items-center gap-1.5 text-xs">
                    {projectTitle !== undefined && <span className="truncate">{projectTitle}</span>}
                    {chat.archived && (
                        <span className="inline-flex shrink-0 items-center gap-1">
                            <ArchiveIcon aria-hidden="true" className="size-3" />
                            {t`Archived`}
                        </span>
                    )}
                </span>
            )}
        </Link>
    );
};

/** A chat found by what is said in it: its title, and the messages that match under it. Each opens the chat at that message. */
const MessageRows: FC<RowProperties> = ({ chat, onOpen, projectTitle, query, time }) => {
    const { t } = useLingui();
    const [isExpanded, setIsExpanded] = useState(false);
    const shown = isExpanded ? chat.messages : chat.messages.slice(0, MATCHES_SHOWN);
    const rest = chat.messages.length - shown.length;

    const openAt = (message: FoundMessage, event: MouseEvent): void => {
        onOpen(event);

        if (!opensElsewhere(event)) {
            scrollToMessage(message._id, { position: { order: message.order, stepOrder: message.stepOrder }, threadId: chat._id });
        }
    };

    return (
        <li>
            <p className="flex items-baseline gap-3 px-3 pt-2 text-sm any-pointer-coarse:text-base">
                <span className="min-w-0 flex-1 truncate">{chat.title || t`New Chat`}</span>
                {projectTitle !== undefined && <span className="text-muted-foreground max-w-[40%] truncate text-xs">{projectTitle}</span>}
                <time className="text-muted-foreground shrink-0 text-xs tabular-nums" dateTime={new Date(lastActivityAt(chat)).toISOString()}>
                    {time}
                </time>
            </p>
            <ul>
                {shown.map((message) => (
                    <li key={message._id}>
                        <Link
                            className={cn(
                                RESULT,
                                "text-muted-foreground flex gap-2 text-sm leading-relaxed",
                                // A prompt that quotes lines of a file: the excerpt is a cut of those lines, so it is kept out of capture.
                                carriesFileQuote(message.text) && "ph-no-capture",
                            )}
                            data-search-result=""
                            hash={`message-${message._id}`}
                            onClick={(event) => openAt(message, event)}
                            params={{ threadId: chat._id }}
                            search={{}}
                            to="/chat/$threadId"
                        >
                            <ArrowElbowDownRightIcon aria-hidden="true" className="mt-1 size-3.5 shrink-0" />
                            <span className="line-clamp-2 min-w-0 break-words">
                                <Highlight query={query} text={buildMatchSnippet(message.text, query, SNIPPET_RADIUS)} />
                            </span>
                        </Link>
                    </li>
                ))}
            </ul>
            {rest > 0 && (
                <Button
                    className="text-muted-foreground ms-7 h-7 px-2 text-xs any-pointer-coarse:h-11"
                    onClick={() => setIsExpanded(true)}
                    size="sm"
                    variant="ghost"
                >
                    {t`Show ${plural(rest, { one: "# more match", other: "# more matches" })}`}
                </Button>
            )}
        </li>
    );
};

const Section: FC<{ children: ReactNode; title: string }> = ({ children, title }) => (
    <section className="mb-5">
        <h3 className="text-muted-foreground px-3 pb-1 text-xs font-medium">{title}</h3>
        {children}
    </section>
);

interface SearchResultsProperties {
    /** The search the server is asked, a pause behind what is typed (`useAskedQuery`). */
    asked: string;
    /** Up from the first result. */
    onLeaveUp: () => void;
    /** A result was opened in this tab. */
    onOpened: () => void;
    query: string;
}

/**
 * What a search found: chats by title, then messages, with a filter that says how many of each there are. It comes after the results, not before
 * the search: nobody has to know first where the words are.
 */
const SearchResults: FC<SearchResultsProperties> = ({ asked, onLeaveUp, onOpened, query }) => {
    const { t } = useLingui();
    const { chats, isLoading, messages, retry, shownQuery } = useChatSearch(query, asked);
    const [filter, setFilter] = useState<Filter>("all");
    const projects = useProjects();
    const clock = useMinuteClock();
    const formatElapsed = useFormatElapsed();
    const projectTitles = useMemo(() => new Map<string, string>(projects.map((project) => [project._id, project.title])), [projects]);
    const messageCount = messages.chats.reduce((sum, chat) => sum + chat.messages.length, 0);
    const isPending = (filter !== "messages" && chats.isPending) || (filter !== "chats" && messages.isPending);
    const showChats = filter !== "messages" && chats.chats.length > 0;
    const showMessages = filter !== "chats" && messages.chats.length > 0;
    const hasFailed = (filter !== "messages" && chats.isError) || (filter !== "chats" && messages.isError);
    const isEmpty = !isPending && !hasFailed && !showChats && !showMessages;
    const total = chats.chats.length + messageCount;

    const countOf = (count: number, part: { hasMore: boolean; isPending: boolean }): string => {
        const more = part.hasMore ? "+" : "";

        return part.isPending ? "" : `${String(count)}${more}`;
    };
    const filters: { count: string; label: string; value: Filter }[] = [
        {
            count: countOf(total, { hasMore: chats.hasMore || messages.hasMore, isPending: chats.isPending || messages.isPending }),
            label: t`All`,
            value: "all",
        },
        { count: countOf(chats.chats.length, chats), label: t`Chats`, value: "chats" },
        { count: countOf(messageCount, messages), label: t`Messages`, value: "messages" },
    ];

    const handleOpen = (event: MouseEvent): void => {
        recordCurrentSearch();

        if (!opensElsewhere(event)) {
            onOpened();
        }
    };

    const rowOf = (chat: FoundChat): RowProperties => {
        return {
            chat,
            onOpen: handleOpen,
            projectTitle: chat.projectId === undefined ? undefined : projectTitles.get(chat.projectId),
            query: shownQuery || query.trim(),
            time: formatElapsed(describeElapsed(lastActivityAt(chat), clock)),
        };
    };

    return (
        // Typed by the person and written in their chats, so kept out of analytics.
        <div aria-busy={isLoading} className="ph-no-capture" onKeyDown={(event) => walkResults(event, onLeaveUp)} role="presentation">
            <div aria-label={t`Show`} className="mb-3 flex gap-1.5 overflow-x-auto px-3 py-1" role="group">
                {filters.map(({ count, label, value }) => (
                    <button
                        aria-pressed={filter === value}
                        className={cn(
                            "focus-visible:ring-ring inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium outline-none focus-visible:ring-2 any-pointer-coarse:h-11 any-pointer-coarse:px-4 any-pointer-coarse:text-sm",
                            filter === value ? "bg-primary text-primary-foreground border-primary" : "border-input text-muted-foreground hover:text-foreground",
                        )}
                        key={value}
                        onClick={() => setFilter(value)}
                        type="button"
                    >
                        {label}
                        <span className="tabular-nums">{count}</span>
                    </button>
                ))}
            </div>

            <p className="sr-only" role="status">
                {!isLoading && !isPending && <Plural one="# result" other="# results" value={total} />}
            </p>

            {showChats && (
                <Section title={t`Chats`}>
                    <ul>
                        {chats.chats.map((chat) => (
                            <li key={chat._id}>
                                <ChatRow {...rowOf(chat)} query={query.trim()} />
                            </li>
                        ))}
                    </ul>
                </Section>
            )}

            {showMessages && (
                <Section title={t`Messages`}>
                    <ul>
                        {messages.chats.map((chat) => (
                            <MessageRows {...rowOf(chat)} key={chat._id} />
                        ))}
                    </ul>
                </Section>
            )}

            {isPending && !hasFailed && (
                <div className="flex flex-col gap-2 px-3">
                    {[0, 1, 2].map((index) => (
                        <Skeleton className="h-9 w-full" key={index} />
                    ))}
                </div>
            )}

            {hasFailed && (
                <div className="flex flex-col items-start gap-2 px-3 text-sm" role="alert">
                    <p>{chats.isError && messages.isError ? t`The search did not work.` : t`Not everything could be searched, so results may be missing.`}</p>
                    <Button onClick={retry} size="sm" variant="outline">
                        {t`Try again`}
                    </Button>
                </div>
            )}

            {isEmpty && (
                <div className="px-3 text-sm">
                    <p>{t`Nothing found for “${shownQuery}”.`}</p>
                    <p className="text-muted-foreground mt-1">{t`Try fewer words, or check the spelling.`}</p>
                </div>
            )}
        </div>
    );
};

export default SearchResults;

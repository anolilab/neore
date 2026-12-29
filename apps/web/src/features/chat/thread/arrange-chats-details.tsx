"use client";

/**
 * What the approval card of an `arrangeChats` call shows: each move with the chats it is on, by title, in the order they will be made. The
 * call names chats by id, which says nothing to a person, so the card reads their titles from the server (`describeArrangement`).
 */

import { useLingui } from "@lingui/react/macro";
import type { ChatMove } from "@neore/backend/chat/arrange-chats-input";
import { arrangeProblem } from "@neore/backend/chat/arrange-chats-input";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";

import { useRequestWords } from "@/features/develop/lib/use-request-noun";

import { spelled } from "../requests/unseen-text";

/** The saved call's moves, or `null` when it is not such a call (a card never guesses). */
export const readChatMoves = (input: unknown): ChatMove[] | null => {
    const moves = (input as { moves?: unknown } | null)?.moves;

    if (!Array.isArray(moves) || moves.some((move: Partial<ChatMove> | null) => typeof move?.move !== "string" || !Array.isArray(move.chatIds))) {
        return null;
    }

    return arrangeProblem(moves as ChatMove[]) === undefined ? (moves as ChatMove[]) : null;
};

/** What the call's ids are called, as the server answers. */
export interface ArrangementNames {
    chats: { id: string; isLocked: boolean; title: string }[];
    collections: { id: string; name: string }[];
}

interface ArrangeChatsDetailsProps {
    /** Anyone but the owner sees that a change waits, never the titles. */
    isOwner: boolean;
    moves: ReadonlyArray<ChatMove>;
    /** `undefined` until the server has answered: Approve is withheld until then. */
    names: ArrangementNames | undefined;
    /** The names could not be loaded: asks again. */
    onRetry?: () => void;
}

const ArrangeChatsDetails: FC<ArrangeChatsDetailsProps> = ({ isOwner, moves, names, onRetry }) => {
    const { i18n, t } = useLingui();
    const { requestNouns } = useRequestWords();

    if (!isOwner) {
        return <p className="text-muted-foreground mt-2 text-sm">{t`A change to the chat list is waiting for the chat owner to approve.`}</p>;
    }

    if (names === undefined) {
        return onRetry ? (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm" role="alert">
                <span className="text-destructive">{t`The chats could not be loaded.`}</span>
                <Button onClick={onRetry} size="sm" type="button" variant="outline">
                    {t`Try again`}
                </Button>
            </div>
        ) : (
            <p className="text-muted-foreground mt-2 text-sm">{t`Loading the chats…`}</p>
        );
    }

    const chats = new Map(names.chats.map((chat) => [chat.id, chat]));
    const collections = new Map(names.collections.map((collection) => [collection.id, spelled(collection.name, "prose")]));

    const wordsOf = ({ collectionId, move, newCollection, until, untilPullRequestChange }: ChatMove): string => {
        switch (move) {
            case "archive": {
                return t`Archive`;
            }
            case "file": {
                if (newCollection) {
                    const name = spelled(newCollection.name, "prose");

                    return t`Put in a new collection, “${name}”`;
                }

                const name = collections.get(collectionId ?? "");

                return name === undefined ? t`Put in a collection that is no longer there` : t`Put in “${name}”`;
            }
            case "pin": {
                return t`Pin`;
            }
            case "restore": {
                return t`Bring back from the archive`;
            }
            case "snooze": {
                if (untilPullRequestChange === true) {
                    return t`Snooze until any of their open ${requestNouns} changes`;
                }

                const when = until === undefined ? "" : new Date(until).toLocaleString(i18n.locale, { dateStyle: "medium", timeStyle: "short" });

                return until === undefined ? t`Snooze until you wake them` : t`Snooze until ${when}`;
            }
            case "unfile": {
                return t`Take out of their collection`;
            }
            case "unpin": {
                return t`Unpin`;
            }
            default: {
                return t`End the snooze`;
            }
        }
    };

    const titleOf = (chatId: string): string => {
        const chat = chats.get(chatId);

        if (chat === undefined) {
            return t`A chat that is no longer available`;
        }

        return chat.isLocked ? t`Locked chat` : spelled(chat.title, "prose") || t`Untitled chat`;
    };

    return (
        <div className="mt-2 space-y-2 text-sm">
            {/* Focusable so a keyboard user can scroll the whole list before approving it. */}
            <div
                aria-label={t`Changes to your chats`}
                className="surface-well max-h-64 space-y-2 overflow-auto rounded-lg p-2"
                role="region"
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region needs keyboard focus
                tabIndex={0}
            >
                {moves.map((move, index) => (
                    <div key={index}>
                        <p className="font-medium">{wordsOf(move)}</p>
                        <ul className="list-disc pl-5">
                            {[...new Set(move.chatIds)].map((chatId) => (
                                <li className="break-words" key={chatId}>
                                    {titleOf(chatId)}
                                </li>
                            ))}
                        </ul>
                    </div>
                ))}
            </div>
            <p className="text-muted-foreground text-xs">{t`Nothing is deleted. You can undo each of these in the sidebar.`}</p>
        </div>
    );
};

export default ArrangeChatsDetails;

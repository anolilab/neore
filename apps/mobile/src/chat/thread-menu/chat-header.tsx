import type { LunoraClient } from "@lunora/client";
import { isSnoozed } from "@neore/client-runtime";
import { Stack } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, Pressable, Text } from "react-native";

import type { ThreadAction } from "@/chat/thread-actions";
import { applyThreadAction, describeResult } from "@/chat/thread-actions";
import { snoozeLineOf, threadText } from "@/chat/thread-text";
import { settleQuietly } from "@/offline/quietly";

import type { ThreadSheet } from "./thread-action-sheet";
import { ThreadActionSheet } from "./thread-action-sheet";
import { threadChanges } from "./thread-changes";
import { useLiveThread } from "./use-live-thread";

export type HeaderClient = Pick<LunoraClient, "action" | "mutation" | "query" | "subscribe">;

interface ChatHeaderProps {
    accountId: string | undefined;
    /** Whether the server can be written to now: the title's menu waits for it. */
    canWrite: boolean;
    client: () => HeaderClient;
    /** The server no longer shows the chat, which was deleted, locked or put in the trash elsewhere: what is saved of it is looked at. */
    onGone: (threadId: string) => void;
    /** The chat was put away (snoozed or archived): the screen leaves it. */
    onPutAway: () => void;
    /** Undefined until the chat can be read. */
    threadId: string | undefined;
}

/**
 * The chat's title, which its owner presses to snooze, wake or archive the chat. A locked chat keeps the plain header: the server sends
 * no title for it, and the phone cannot unlock it.
 */
export const ChatHeader = ({ accountId, canWrite, client, onGone, onPutAway, threadId }: ChatHeaderProps) => {
    const { answeredAt, thread } = useLiveThread(client, threadId, onGone);
    const [sheet, setSheet] = useState<ThreadSheet>();
    const [isActing, setIsActing] = useState(false);
    // When the chat last answered, or its menu was opened: a snooze that has ended by then is over.
    const [menuOpenedAt, setMenuOpenedAt] = useState(() => Date.now());
    const now = Math.max(answeredAt, menuOpenedAt);

    // Another chat has no menu open.
    useEffect(() => () => setSheet(undefined), [threadId]);

    const text = threadText();
    const title = thread?.title || "Chat";
    const isOwner = thread !== undefined && accountId !== undefined && thread.userId === accountId;
    const snoozedUntil = isSnoozed(thread?.snoozedUntil ?? undefined, now) ? thread?.snoozedUntil : undefined;
    const isDisabled = !canWrite || isActing;

    const act = async (action: ThreadAction) => {
        if (threadId === undefined) {
            return;
        }

        setIsActing(true);

        // `applyThreadAction` never rejects: what could not be changed is in its result.
        const result = await applyThreadAction(client(), action, [threadId]);

        setIsActing(false);

        if (result.done.length === 0) {
            Alert.alert(describeResult(action, result));

            return;
        }

        threadChanges.publish({ action, result });

        if (action.kind === "snooze" || action.kind === "archive") {
            onPutAway();
        }
    };

    const heading = () => (
        <Pressable
            accessibilityHint={isOwner ? text.chatActions : undefined}
            accessibilityRole={isOwner ? "button" : "header"}
            accessibilityState={isOwner ? { disabled: isDisabled } : undefined}
            disabled={!isOwner || isDisabled}
            onPress={() => {
                setMenuOpenedAt(Date.now());
                setSheet("menu");
            }}
            style={{ justifyContent: "center", maxWidth: 240, minHeight: 44 }}
        >
            <Text numberOfLines={1} style={{ fontSize: 17, fontWeight: "600" }}>
                {isOwner ? `${title} ▾` : title}
            </Text>
            {snoozedUntil === undefined || snoozedUntil === null ? null : <Text numberOfLines={1} style={{ fontSize: 11 }}>{snoozeLineOf({ snoozedUntil, snoozePullRequestSince: thread?.snoozePullRequestSince ?? undefined }, text)}</Text>}
        </Pressable>
    );

    return (
        <>
            <Stack.Screen options={{ headerTitle: heading, title }} />
            {sheet !== undefined && isOwner && !isDisabled
                ? (
                <ThreadActionSheet
                    client={client}
                    isArchived={thread.status === "archived"}
                    isSnoozed={snoozedUntil !== undefined && snoozedUntil !== null}
                    onAction={(action) => settleQuietly(act(action))}
                    onClose={() => setSheet(undefined)}
                    onOpen={setSheet}
                    sheet={sheet}
                    threadId={threadId ?? ""}
                    title={title}
                />
                )
                : null}
        </>
    );
};

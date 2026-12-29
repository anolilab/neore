import { canStopRunChat, mayBeKept } from "@neore/client-runtime";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

import { settleQuietly } from "@/offline/quietly";

import type { HostSession } from "./host-session";
import { KeepOne } from "./keep-one";
import { retireText } from "./retire-text";
import type { HostRunText } from "./text";
import type { RunChat, RunClient } from "./use-run";
import { runChatName, useRun } from "./use-run";

interface RunProps {
    announce: (message: string) => void;
    client: () => RunClient;
    isStopDisabled: boolean;
    onOpen: (threadId: string) => void;
    text: HostRunText;
    threadId: string;
}

const RunRow = ({ chat, isHere, onOpen, text }: Pick<RunProps, "onOpen" | "text"> & { chat: RunChat; isHere: boolean }) => {
    const states: Record<RunChat["state"], string> = {
        ended: text.ended,
        not_started: text.notStarted,
        ready: text.ready,
        starting: text.starting,
        waiting: text.waitingForYou,
        working: text.working,
    };

    const words = retireText();
    const folders = { archived: text.ended, left: words.stays, removed: words.removed, running: words.running, stayed: words.stays };

    return (
        <Pressable
            accessibilityRole="link"
            accessibilityState={{ disabled: isHere, selected: isHere }}
            disabled={isHere}
            onPress={() => onOpen(chat.threadId)}
            style={{ alignItems: "center", flexDirection: "row", gap: 8, justifyContent: "space-between", minHeight: 44 }}
        >
            <Text style={{ flexShrink: 1, fontWeight: isHere ? "600" : "400" }}>{runChatName(chat)}</Text>
            <Text style={{ fontSize: 12 }}>
                {[chat.retire === undefined ? states[chat.state] : folders[chat.retire.state], chat.continuesLater && text.continuesLater, chat.archived && text.archived].filter(Boolean).join(" · ")}
            </Text>
        </Pressable>
    );
};

const Run = ({ announce, client, isStopDisabled, onOpen, text, threadId }: RunProps) => {
    const { chats, isStopping, notice, stopAll } = useRun({ announce, client, text, threadId });
    const [isOpen, setIsOpen] = useState(false);

    if (chats.length < 2) {
        return null;
    }

    const here = chats.find((chat) => chat.threadId === threadId);
    const canKeep = mayBeKept(here?.retire) && chats.some((chat) => chat !== here && chat.archived !== true);
    const working = chats.filter(({ liveStreamId }) => liveStreamId !== undefined).length;
    const isDisabled = isStopDisabled || isStopping || chats.every((chat) => !canStopRunChat(chat));

    return (
        <View style={{ paddingHorizontal: 12 }}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: isOpen }} onPress={() => setIsOpen(!isOpen)} style={{ justifyContent: "center", minHeight: 44 }}>
                <Text style={{ fontSize: 12 }}>
                    {[text.runTitle, String(chats.length), working > 0 && `${text.working}: ${String(working)}`].filter(Boolean).join(" · ")}
                </Text>
            </Pressable>
            {isOpen
                ? (
                <>
                    {chats.map((chat) => <RunRow chat={chat} isHere={chat.threadId === threadId} key={chat.threadId} onOpen={onOpen} text={text} />)}
                    <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ disabled: isDisabled }}
                        disabled={isDisabled}
                        onPress={() => settleQuietly(stopAll())}
                        style={{ alignSelf: "flex-start", justifyContent: "center", minHeight: 44, opacity: isDisabled ? 0.5 : 1 }}
                    >
                        <Text style={{ fontWeight: "600" }}>{text.stopAll}</Text>
                    </Pressable>
                    {here !== undefined && canKeep
                        ? <KeepOne announce={announce} client={client} isDisabled={isStopDisabled} name={runChatName(here)} nameOf={runChatName} threadId={threadId} />
                        : null}
                </>
                )
                : null}
            {notice === undefined ? null : <Text style={{ fontSize: 12 }}>{notice}</Text>}
        </View>
    );
};

/**
 * The other chats of the message this chat was started with, folded behind one line: where each stands, a way to it, and one Stop for those that do something.
 * Nothing for a chat that was started alone.
 */
export const RunGroup = ({ session, threadId, ...props }: Omit<RunProps, "threadId"> & { session: HostSession | undefined; threadId: string | undefined }) => {
    if (threadId === undefined || session?.isOneOfSeveral !== true) {
        return null;
    }

    return <Run key={threadId} {...props} threadId={threadId} />;
};

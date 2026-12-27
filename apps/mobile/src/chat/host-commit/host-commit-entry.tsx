import type { LunoraClient } from "@lunora/client";
import { Stack } from "expo-router";
import { useState } from "react";
import { Pressable, Text } from "react-native";

import { COLORS } from "@/lib/colors";

import { CommitSheet } from "./commit-sheet";
import type { CommitDraft } from "./draft";
import { EMPTY_DRAFT } from "./draft";
import { MIN_TARGET } from "./size";
import { hostCommitText } from "./text";
import { useCanCommitThread } from "./use-can-commit-thread";
import { useChangedFiles } from "./use-changed-files";
import { useHostCommit } from "./use-host-commit";
import { useIsDirectCommitOn } from "./use-is-direct-commit-on";

type EntryClient = Pick<LunoraClient, "action" | "mutation" | "query" | "subscribe">;

interface HostCommitEntryProps {
    accountId: string | undefined;
    /** Whether the server can be written to now. */
    canWrite: boolean;
    client: () => EntryClient;
    /** Whether the chat runs on a computer: the screen's host session, which is none for a cloud chat and for one the server refuses. */
    isHostChat: boolean;
    /** Undefined until the chat can be read. */
    threadId: string | undefined;
}

const Entry = ({ accountId, canWrite, client, isHostChat, threadId }: HostCommitEntryProps) => {
    const text = hostCommitText();
    const isOn = useIsDirectCommitOn(isHostChat);
    // Asked only for a chat on a computer, with the rollout on: any other chat follows nothing.
    const isAllowed = useCanCommitThread(client, accountId, isOn && isHostChat ? threadId : undefined);
    // Here, not in the sheet: the commit made and its pull request step outlive the sheet being closed.
    const commit = useHostCommit(client, threadId ?? "");
    const [isOpen, setIsOpen] = useState(false);
    // Kept here too, and in memory only: the text of a person's repository is never saved.
    const [draft, setDraft] = useState<CommitDraft>(EMPTY_DRAFT);
    const { files, reread } = useChangedFiles(client, threadId ?? "", isOpen && isAllowed);

    const button = () => (
        <Pressable
            accessibilityHint={text.entryHint}
            accessibilityLabel={text.entryHint}
            accessibilityRole="button"
            onPress={() => setIsOpen(true)}
            style={{ justifyContent: "center", minHeight: MIN_TARGET, minWidth: MIN_TARGET, paddingHorizontal: 8 }}
        >
            <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{text.entryLabel}</Text>
        </Pressable>
    );

    return (
        <>
            {/* Always drawn: a screen's options stay in place when this goes, so a chat that stops qualifying says "no button" itself. */}
            <Stack.Screen options={{ headerRight: isAllowed ? button : undefined }} />
            {isOpen && isAllowed ? <CommitSheet canWrite={canWrite} commit={commit} draft={draft} files={files} onClose={() => setIsOpen(false)} onDraft={setDraft} onReread={reread} /> : null}
        </>
    );
};

/**
 * The action "Commit and open a pull request" for a chat that runs on the person's computer: a header action opening the sheet that commits what the agent changed
 * and opens the pull request. Shown only while the server has the rollout on for this account (the web's flag `direct-commit-pr`), for a chat on a computer, to its
 * owner, and never for a locked chat. Keyed by the chat, so one chat's commit and text never show in another.
 */
export const HostCommitEntry = ({ threadId, ...props }: HostCommitEntryProps) => <Entry key={threadId ?? "none"} {...props} threadId={threadId} />;

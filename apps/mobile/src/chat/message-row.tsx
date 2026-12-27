import { memo } from "react";
import { Pressable, Text, View } from "react-native";

import type { AgentChanges } from "./agent-changes/agent-patches";
import { ChangedFiles } from "./agent-changes/changed-files";
import type { ShownRow } from "./chunk-batcher";
import { deletedUserText } from "./deleted-user-text";
import type { ChatFile } from "./files/chat-files";
import { MessageFiles } from "./files/message-files";
import type { OpenOutcome } from "./files/open-file";
import { VoiceTranscript } from "./files/voice-note";
import { HostQuestionsRecord } from "./host-questions/host-questions-record";
import { HostSteeredText } from "./host-run/host-steer-text";
import { shareableMessageText, shareLabel } from "./share-message";

/** A message's words: cut where the person added words to the turn that wrote them, when they did. */
const RowText = ({ row }: { row: ShownRow }) => {
    // A reply that used tools and wrote no text still shows the words the person added to its turn.
    if (row.hostSteers !== undefined) {
        return <HostSteeredText steers={row.hostSteers} text={row.text} />;
    }

    return <Text selectable>{row.text || (row.role === "assistant" ? "..." : "")}</Text>;
};

interface MessageRowProps {
    onOpenChanges: (threadId: string, changes: AgentChanges, path: string) => void;
    onOpenFile: (file: ChatFile) => Promise<OpenOutcome>;
    onShare: (text: string) => void;
    row: ShownRow;
}

/**
 * One message of the chat. Memoised on the row's identity: a streamed chunk replaces only the row it lands in
 * (`appendTexts`), so every other row skips its render. The handlers must be stable for that to hold.
 */
export const MessageRowView = memo(({ onOpenChanges, onOpenFile, onShare, row }: MessageRowProps) => {
    // A divider of the chat, such as where a coding agent went on by itself: a line across it, from nobody.
    if (row.role === "system" && row.text !== "") {
        return (
            <View style={{ alignSelf: "center", padding: 12 }}>
                <Text style={{ fontSize: 12, opacity: 0.6, textAlign: "center" }}>{row.text}</Text>
            </View>
        );
    }

    // Only a finished message can be shared: one still streaming, or one that failed, is not the whole text.
    const isFinished = row.status === "success" || row.finished === true;
    const shareText = isFinished ? shareableMessageText({ text: row.shareText }) : undefined;

    // A reply can be a file, changed files or an answered question alone: there are no words to wait for then.
    const hasOnlyParts = row.text === "" && row.hostSteers === undefined && (row.hostQuestions !== undefined || row.hostChanges !== undefined || row.files !== undefined);

    return (
        <View style={{ alignSelf: row.role === "user" ? "flex-end" : "flex-start", maxWidth: "85%", padding: 12 }}>
            {row.isFromDeletedUser === true && row.role === "user" && <Text style={{ fontSize: 12, opacity: 0.6 }}>{deletedUserText()}</Text>}
            {hasOnlyParts ? null : <RowText row={row} />}
            {row.files === undefined ? null : <MessageFiles files={row.files} onOpen={onOpenFile} threadId={row.threadId} />}
            {row.stopNote === undefined ? null : <Text style={{ fontSize: 12, opacity: 0.6 }}>{row.stopNote}</Text>}
            {row.voiceTranscript === undefined ? null : <VoiceTranscript text={row.voiceTranscript} />}
            {row.hostChanges === undefined ? null : <ChangedFiles changes={row.hostChanges} onOpen={(changes, path) => onOpenChanges(row.threadId, changes, path)} />}
            {row.hostQuestions === undefined ? null : <HostQuestionsRecord questions={row.hostQuestions} />}
            {shareText !== undefined && (
                <Pressable
                    accessibilityLabel={shareLabel({ role: row.role, text: shareText })}
                    accessibilityRole="button"
                    onPress={() => onShare(shareText)}
                    style={{
                        alignItems: "center",
                        alignSelf: "flex-start",
                        justifyContent: "center",
                        minHeight: 44,
                        minWidth: 44,
                        paddingHorizontal: 12,
                    }}
                >
                    <Text style={{ fontSize: 12 }}>Share</Text>
                </Pressable>
            )}
        </View>
    );
});

MessageRowView.displayName = "MessageRowView";

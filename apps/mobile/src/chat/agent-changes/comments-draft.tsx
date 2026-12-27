import { containsSecret } from "@neore/ai/utils";
import { composeDiffComments } from "@neore/client-runtime";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";

import { fill } from "../collections/text";
import type { HostSessionState } from "../host-run/use-host-session";
import { useChangesColors } from "./colors";
import { CommentCard, CommentDialog, QuietButton, UnfinishedComment } from "./comment-parts";
import { diffCommentsText } from "./comments-text";
import type { DiffComments } from "./diff-comments-store";
import { useChatComments } from "./diff-comments-store";
import { placeWords } from "./place-words";

/** Why the comments cannot go to this chat: only an agent on a computer takes them. */
const computerReasonOf = (session: HostSessionState["session"]): string | undefined => {
    if (session) {
        return undefined;
    }

    return session === undefined ? diffCommentsText().checking : diffCommentsText().cloud;
};

/** The comments drafted in a chat, above its message box, until they go to the agent as one message. `reason` says why no message can go now. */
export const CommentsDraft = ({ chat, comments, isBlocked, isShown, onSend, reason, session }: {
    chat: string;
    comments: DiffComments;
    isBlocked: boolean;
    /** Whether the chat is the screen in front: the diff's screen, over it, draws the box itself. */
    isShown: boolean;
    onSend: (message: string) => void;
    reason: string | undefined;
    session: HostSessionState["session"];
}) => {
    const text = diffCommentsText();
    const colors = useChangesColors();
    const { box, comments: drafted } = useChatComments(comments, chat);
    const [isExpanded, setIsExpanded] = useState(false);

    if (box === undefined && drafted.length === 0) {
        return null;
    }

    const composed = composeDiffComments(drafted);
    // As the message box asks before a secret goes out. The quoted lines are the server's already: they are in the reply's patch.
    const secretive = drafted.find((comment) => containsSecret(comment.text));
    const blocked = reason ?? computerReasonOf(session);
    const shortened = composed.ok && composed.truncated ? text.shortened : undefined;
    const problem = composed.ok ? undefined : text.tooLong;
    const note = secretive === undefined ? problem ?? blocked ?? shortened : fill(text.secret, { place: placeWords(secretive) });

    return (
        // Half the screen at most, so the largest text leaves room for the chat and its message box.
        <ScrollView keyboardShouldPersistTaps="handled" style={{ backgroundColor: colors.surface, borderColor: colors.border, borderTopWidth: 1, flexGrow: 0, maxHeight: "50%" }}>
            {drafted.length > 0 && (
                <>
                    <Pressable
                        accessibilityLabel={fill(text.commentsReady, { count: drafted.length })}
                        accessibilityRole="button"
                        accessibilityState={{ expanded: isExpanded }}
                        onPress={() => setIsExpanded(!isExpanded)}
                        style={{ alignItems: "center", flexDirection: "row", gap: 8, minHeight: 44, paddingHorizontal: 12 }}
                    >
                        <Text style={{ color: colors.text, flexShrink: 1, fontWeight: "600" }}>{fill(text.commentsReady, { count: drafted.length })}</Text>
                        <Text style={{ color: colors.muted }}>{isExpanded ? "▾" : "▸"}</Text>
                    </Pressable>
                    <View style={{ alignItems: "flex-start", gap: 8, paddingBottom: 12, paddingHorizontal: 12 }}>
                        {note !== undefined && <Text accessibilityLiveRegion="polite" style={{ color: colors.text }}>{note}</Text>}
                        <QuietButton
                            isOff={isBlocked || !session || !composed.ok || secretive !== undefined}
                            label={text.send}
                            onPress={() => {
                                if (composed.ok) {
                                    onSend(composed.text);
                                }
                            }}
                        />
                    </View>
                    {isExpanded && drafted.map((comment) => <CommentCard chat={chat} comment={comment} comments={comments} key={comment.id} />)}
                </>
            )}
            <UnfinishedComment chat={chat} comments={comments} />
            {isShown && <CommentDialog chat={chat} comments={comments} />}
        </ScrollView>
    );
};

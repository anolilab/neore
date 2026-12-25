import { Pressable, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { formatMoment } from "@/offline/labels";

import type { HostSession } from "./host-session";
import { canContinue, isSessionClosed, startFailureOf } from "./host-session";
import type { HostRunText } from "./text";

const statusWords = (session: HostSession, isStale: boolean, text: HostRunText): string => {
    // The phone never hears from the computer itself, so a computer that went silent, or a read from before the connection was lost, is "last seen".
    if (session.status !== "ended" && (isStale || session.status === "offline")) {
        return session.lastEventAt === undefined ? text.offlineStatus : fill(text.lastSeen, { when: formatMoment(session.lastEventAt, {}) });
    }

    return { busy: text.working, ended: text.ended, idle: text.ready, offline: text.offlineStatus, starting: text.starting }[session.status];
};

interface HostBarProps {
    isContinueDisabled: boolean;
    /** Offline or still connecting: what is known of the computer is from before. */
    isStale: boolean;
    onContinue: () => void;
    /** The chat's session, once it may be shown: there is no bar without one. */
    session: HostSession | undefined;
    text: HostRunText;
}

const Bar = ({ isContinueDisabled, isStale, onContinue, session, text }: HostBarProps & { session: HostSession }) => {
    const startFailure = startFailureOf(session);

    return (
    <View style={{ gap: 4, paddingHorizontal: 12, paddingTop: 8 }}>
        <Text numberOfLines={2} style={{ fontSize: 12 }}>
            {[session.agentLabel, session.folderLabel, session.worktree?.branch, statusWords(session, isStale, text)].filter(Boolean).join(" · ")}
        </Text>
        {/* A chat that takes no message says this at the message box already. */}
        {startFailure !== undefined && !isSessionClosed(session) ? <Text style={{ fontSize: 12 }}>{text[startFailure]}</Text> : null}
        {canContinue(session)
            ? (
            <View style={{ alignItems: "center", flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <Text style={{ flexShrink: 1, fontSize: 12 }}>{text.cutOff}</Text>
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: isContinueDisabled }}
                    disabled={isContinueDisabled}
                    onPress={onContinue}
                    style={{ justifyContent: "center", minHeight: 44, opacity: isContinueDisabled ? 0.5 : 1, paddingHorizontal: 12 }}
                >
                    <Text style={{ fontWeight: "600" }}>{text.continue}</Text>
                </Pressable>
            </View>
            )
            : null}
    </View>
    );
};

/** Above the message box of a chat that runs on a computer: which agent and folder, how it stands, and Continue after a turn that was cut off. */
export const HostBar = ({ session, ...props }: HostBarProps) => {
    if (session === undefined) {
        return null;
    }

    return <Bar {...props} session={session} />;
};

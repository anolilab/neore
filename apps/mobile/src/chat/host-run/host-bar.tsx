import { Pressable, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { formatMoment } from "@/offline/labels";

import type { HostSession } from "./host-session";
import { canContinue, isSessionClosed, startFailureOf } from "./host-session";
import { retireNotice, retireText } from "./retire-text";
import type { HostRunText } from "./text";

const statusWords = (session: HostSession, isStale: boolean, text: HostRunText): string => {
    // The phone never hears from the computer itself, so a computer that went silent, or a read from before the connection was lost, is "last seen".
    if (session.status !== "ended" && (isStale || session.status === "offline")) {
        return session.lastEventAt === undefined ? text.offlineStatus : fill(text.lastSeen, { when: formatMoment(session.lastEventAt, {}) });
    }

    // The server opens a new session for the next message, so the chat is not over: "Ended" stays for one that takes no message, or whose agent could not start.
    if (session.status === "ended" && !isSessionClosed(session) && startFailureOf(session) === undefined) {
        return text.ready;
    }

    if (session.loadsHistory === true) {
        return text.loading;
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

/** `startFailure`: why the agent never started, in a chat that still takes a message. One that does not says so at the message box. */
type BarProps = HostBarProps & { session: HostSession; startFailure: ReturnType<typeof startFailureOf> };

const Bar = ({ isContinueDisabled, isStale, onContinue, session, startFailure, text }: BarProps) => (
    <View style={{ gap: 4, paddingHorizontal: 12, paddingTop: 8 }}>
        <Text numberOfLines={2} style={{ fontSize: 12 }}>
            {[session.agentLabel, session.modelName, session.folderLabel, session.worktree?.branch, statusWords(session, isStale, text)].filter(Boolean).join(" · ")}
        </Text>
        {session.withoutProject === true ? <Text style={{ fontSize: 12 }}>{text.withoutProject}</Text> : null}
        {startFailure === undefined ? null : <Text style={{ fontSize: 12 }}>{text[startFailure]}</Text>}
        {session.retire === undefined || session.status !== "ended" ? null : <Text style={{ fontSize: 12 }}>{retireNotice(session.retire, retireText())}</Text>}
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

/** Above the message box of a chat that runs on a computer: which agent and folder, how it stands, and Continue after a turn that was cut off. */
export const HostBar = ({ session, ...props }: HostBarProps) => {
    if (session === undefined) {
        return null;
    }

    return <Bar {...props} session={session} startFailure={isSessionClosed(session) ? undefined : startFailureOf(session)} />;
};

import { useEffect, useRef } from "react";
import { Text, View } from "react-native";

import { fill } from "../collections/text";
import type { HostStage } from "../stop-reply";
import type { HostSession } from "./host-session";
import { HostSteeredText } from "./host-steer-text";
import type { HostRunText } from "./text";
import type { HostTurnClient } from "./use-host-turn";
import { useHostTurn } from "./use-host-turn";

interface HostTurnViewProps {
    announce: (message: string) => void;
    client: () => HostTurnClient;
    isPaused: boolean;
    lastRowId: string | undefined;
    /** The chat's session, once it may be shown. */
    session: HostSession | undefined;
    stage: HostStage | undefined;
    streamId: string | undefined;
    text: HostRunText;
}

/** The turn's words, cut where the person added words to it when they did. */
const TurnText = ({ steers, text }: { steers: { at: number; words: string }[] | undefined; text: string }) => {
    if (steers === undefined) {
        return <Text selectable>{text}</Text>;
    }

    return <HostSteeredText steers={steers} text={text} />;
};

const LiveTurn = ({ announce, client, isPaused, lastRowId, session, stage, streamId, text }: HostTurnViewProps & { session: HostSession }) => {
    const turn = useHostTurn({ client, isPaused, lastRowId, streamId });
    const spoken = useRef<{ streamId: string; words: string } | undefined>(undefined);
    const stageWords = stage && { accepted: text.sending, received: text.waiting, running: text.working }[stage];
    const isSilent = stage !== undefined && turn?.silentMinutes !== undefined;
    const words = stage !== undefined && turn?.waitsForServer === true ? text.waitingForServer : stageWords;

    // Each stage is said once, and the end; the text and the steps stay silent, or they would flood the reader.
    useEffect(() => {
        if (streamId !== undefined && words !== undefined && (spoken.current?.streamId !== streamId || spoken.current.words !== words)) {
            spoken.current = { streamId, words };
            announce(words);
        }

        // Only the end of the turn that was followed here, once it is known how it ended: a chat locked meanwhile says nothing.
        if (streamId === undefined && spoken.current !== undefined && spoken.current.streamId === session.lastEndStreamId) {
            spoken.current = undefined;
            announce(session.lastEndedReason === "finished" ? text.finished : text.stopped);
        }
    }, [announce, session.lastEndedReason, session.lastEndStreamId, streamId, text, words]);

    // Said once, without the minutes, which go on.
    useEffect(() => {
        if (isSilent) {
            announce(text.silent);
        }
    }, [announce, isSilent, text]);

    if (turn === undefined) {
        return null;
    }

    return (
        <View style={{ alignSelf: "flex-start", gap: 4, maxWidth: "85%", padding: 12 }}>
            {turn.text === "" ? null : <TurnText steers={turn.steers} text={turn.text} />}
            {words === undefined ? null : <Text style={{ fontSize: 12 }}>{turn.step === undefined || turn.waitsForServer ? words : `${words}: ${turn.step}`}</Text>}
            {isSilent ? <Text style={{ fontSize: 12 }}>{`${text.silent} ${fill(text.silentFor, { minutes: String(turn.silentMinutes) })}`}</Text> : null}
        </View>
    );
};

/**
 * A coding agent's running turn below the saved messages. It reads the turn itself, so the chat screen and its list do not render for each
 * read, and nothing without a session the screen may show. Says how far the message got: "Working" only once the agent runs, never while the computer has not taken it.
 */
export const HostTurnView = ({ session, ...props }: HostTurnViewProps) => {
    if (session === undefined) {
        return null;
    }

    return <LiveTurn {...props} session={session} />;
};

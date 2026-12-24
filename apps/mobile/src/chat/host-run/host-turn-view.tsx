import { useEffect, useRef } from "react";
import { Text, View } from "react-native";

import type { HostRunText } from "./text";
import type { HostTurn, HostTurnClient } from "./use-host-turn";
import { useHostTurn } from "./use-host-turn";

interface HostTurnViewProps {
    announce: (message: string) => void;
    client: () => HostTurnClient;
    isPaused: boolean;
    lastRowId: string | undefined;
    streamId: string | undefined;
    text: HostRunText;
}

const stageWords = ({ stage }: HostTurn, text: HostRunText): string => ({ accepted: text.sending, received: text.waiting, running: text.working })[stage];

/**
 * A coding agent's running turn below the saved messages. It reads the turn itself, so the chat screen and its list do not render for each
 * read. Says how far the message got: "Working" only once the agent runs, never while the computer has not taken it.
 */
export const HostTurnView = ({ announce, client, isPaused, lastRowId, streamId, text }: HostTurnViewProps) => {
    const turn = useHostTurn({ client, isPaused, lastRowId, streamId });
    const spoken = useRef<{ streamId: string; words: string } | undefined>(undefined);
    const words = streamId === undefined || turn === undefined ? undefined : stageWords(turn, text);

    // Each stage is said once, and the end; the text and the steps stay silent, or they would flood the reader.
    useEffect(() => {
        if (streamId === undefined) {
            if (spoken.current !== undefined) {
                spoken.current = undefined;
                announce(text.finished);
            }

            return;
        }

        if (words !== undefined && (spoken.current?.streamId !== streamId || spoken.current.words !== words)) {
            spoken.current = { streamId, words };
            announce(words);
        }
    }, [announce, streamId, text, words]);

    if (turn === undefined) {
        return null;
    }

    return (
        <View style={{ alignSelf: "flex-start", gap: 4, maxWidth: "85%", padding: 12 }}>
            {turn.text === "" ? null : <Text selectable>{turn.text}</Text>}
            {words === undefined ? null : <Text style={{ fontSize: 12 }}>{turn.step === undefined ? words : `${words}: ${turn.step}`}</Text>}
        </View>
    );
};

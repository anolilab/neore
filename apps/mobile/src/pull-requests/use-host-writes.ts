import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";

import type { HostFailure } from "./ask-host";
import { conversationText } from "./conversation-text";
import { sendToHost } from "./send-to-host";
import { pullRequestText } from "./text";
import { writeWords } from "./words";

/** What the server answers to a write on the Git host. */
type HostWriteAnswer = { reason: string | null; status: "rejected" } | { status: "ok" } | { status: "unconfirmed" } | { status: HostFailure };

/** What came of a write: `words` say why it did not go through, or that it may have. */
type WriteOutcome<Answer> = { answer: Extract<Answer, { status: "ok" }>; words?: undefined } | { answer?: undefined; words: string };

export interface HostWrites {
    /** What a write is out for: every other one waits for it. */
    busyId: string | undefined;
    /** Why the last write did not go through, and what it was for. */
    notice: { id: string; words: string } | undefined;

    /**
     * Sends one write, or nothing (`undefined`) while another is out. The outcome comes back even when the screen is gone by then, so a
     * kept text is settled either way; `done` and a failure are said only while the screen is there.
     */
    send: <Answer extends HostWriteAnswer>(id: string, done: string, write: (signal: AbortSignal) => Promise<Answer>) => Promise<WriteOutcome<Answer> | undefined>;
}

/** Small writes on the Git host (a reply, a resolved conversation, a viewed mark): one call per press, one at a time, never repeated. */
export const useHostWrites = (host: string): HostWrites => {
    const [busyId, setBusyId] = useState<string | undefined>();
    const [notice, setNotice] = useState<HostWrites["notice"]>();
    // Answers at the press, before the next render: two presses send one write.
    const isOut = useRef(false);
    const isMounted = useRef(true);

    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;
        };
    }, []);

    const send: HostWrites["send"] = async <Answer extends HostWriteAnswer>(id: string, done: string, write: (signal: AbortSignal) => Promise<Answer>) => {
        if (isOut.current) {
            return undefined;
        }

        isOut.current = true;
        setBusyId(id);
        setNotice(undefined);

        const answer = await sendToHost(write);

        const words = answer.status === "ok" ? undefined : writeWords(answer, host, conversationText(), pullRequestText());

        isOut.current = false;

        if (isMounted.current) {
            setBusyId(undefined);
            setNotice(words === undefined ? undefined : { id, words });
            AccessibilityInfo.announceForAccessibility(words ?? done);
        }

        return words === undefined ? { answer: answer as Extract<Answer, { status: "ok" }> } : { words };
    };

    return { busyId, notice, send };
};

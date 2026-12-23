"use client";

/**
 * Reads a reply to screen-reader users while it streams (WCAG 4.1.3), a sentence or a line at a time. Each piece is added to a `log`
 * region, so a reader queues it behind the one before instead of losing that one. The message list owns it, not the streaming
 * placeholder: the placeholder goes the moment the reply ends, and the last sentence is only known to be complete then.
 */

import { useLingui } from "@lingui/react/macro";
import type { FC, Ref } from "react";
import { useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";

import { useStreamedReplyStore } from "./streamed-reply-store";
import { spokenChunk, streamedChunkEnd } from "./streamed-text-chunks";

/** A first sight of this much text is a reply that was already under way (a chat opened mid-turn): only what follows is read. */
export const BACKLOG_LENGTH = 600;
/** Pieces kept in the region. Older ones are removed, which a reader does not announce. */
const KEPT_PIECES = 4;
/** How long the last pieces stay after the reply ends, so the region does not keep a second copy of the reply. */
const CLEAR_AFTER_MS = 10_000;

export interface StreamedReplyHandle {
    /** The reply's text so far, from the stream `streamId`. */
    push: (streamId: string, text: string) => void;
}

interface Piece {
    id: number;
    text: string;
}

interface StreamedReplyAnnouncementProperties {
    /** Whether the streaming placeholder is up. Its end is the reply's end. */
    active: boolean;
    /** The saved reply's text, read for the tail when it continues what was streamed. */
    finalText?: string;
    ref?: Ref<StreamedReplyHandle>;
    threadId: string | undefined;
}

const StreamedReplyAnnouncement: FC<StreamedReplyAnnouncementProperties> = ({ active, finalText, ref, threadId }) => {
    const { t } = useLingui();
    const codeLabel = t`Code block.`;
    const [pieces, setPieces] = useState<Piece[]>([]);
    const stream = useRef<{ id: string; spoken: number; text: string } | null>(null);
    const nextId = useRef(0);

    const say = useCallback(
        (markdown: string) => {
            const text = spokenChunk(markdown, codeLabel);

            if (text === "") {
                return;
            }

            nextId.current += 1;

            const piece = { id: nextId.current, text };

            setPieces((current) => [...current, piece].slice(-KEPT_PIECES));

            if (threadId !== undefined) {
                useStreamedReplyStore.getState().setReadOut(threadId, true);
            }
        },
        [codeLabel, threadId],
    );

    useImperativeHandle(ref, () => {
        return {
            push: (streamId: string, text: string) => {
                let { current } = stream;

                if (current?.id !== streamId) {
                    if (text === "") {
                        return;
                    }

                    current = { id: streamId, spoken: text.length > BACKLOG_LENGTH ? text.length : 0, text };
                    stream.current = current;
                    setPieces([]);

                    if (threadId !== undefined) {
                        useStreamedReplyStore.getState().setReadOut(threadId, false);
                    }
                }

                // A retried stream writes other text: what it repeats is not read twice.
                if (!text.startsWith(current.text.slice(0, current.spoken))) {
                    current.spoken = text.length;
                }

                current.text = text;

                const end = streamedChunkEnd(text, current.spoken);

                if (end > current.spoken) {
                    say(text.slice(current.spoken, end));
                    current.spoken = end;
                }
            },
        };
    }, [say, threadId]);

    // A reply starts out not read: one that never streams its text here keeps its snippet in the completion announcement.
    useEffect(() => {
        if (active && threadId !== undefined) {
            useStreamedReplyStore.getState().setReadOut(threadId, false);
        }
    }, [active, threadId]);

    useEffect(() => {
        const { current } = stream;

        if (active || !current) {
            return undefined;
        }

        const text = finalText?.startsWith(current.text) ? finalText : current.text;

        if (text.length > current.spoken) {
            say(text.slice(current.spoken));
            current.spoken = text.length;
            current.text = text;
        }

        const timer = setTimeout(setPieces, CLEAR_AFTER_MS, []);

        return () => {
            clearTimeout(timer);
        };
    }, [active, finalText, say]);

    return (
        <div aria-label={t`Reply text`} aria-live="polite" className="sr-only" role="log">
            {pieces.map((piece) => (
                <p key={piece.id}>{piece.text}</p>
            ))}
        </div>
    );
};

export default StreamedReplyAnnouncement;

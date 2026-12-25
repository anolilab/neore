import { useEffect, useRef, useState } from "react";

import type { HostPermission, PermissionChoice, PermissionClient } from "./api";
import { answerPermission, watchHostPermissions } from "./api";
import type { HostPermissionText } from "./text";

/**
 * How long a taken answer may leave its request waiting before the card opens again: the computer claims a call within a minute or the
 * call lapses, and the person must then be able to answer again.
 */
export const SENT_PATIENCE_MS = 75_000;

export interface PermissionCardState {
    failure?: string;
    send: "idle" | "sending" | "sent";
}

const IDLE: PermissionCardState = { send: "idle" };

export interface HostPermissionsState {
    answer: (request: HostPermission, choice: PermissionChoice) => Promise<void>;
    cardOf: (request: HostPermission) => PermissionCardState;
    /** The requests the live turn waits on, oldest first. */
    requests: HostPermission[];
}

/**
 * The permission requests of the chat on screen and how far each answer got, by request id. `threadId` is undefined until the chat can be
 * read, and `enabled` is false unless a computer's turn is live, which is never told of a locked chat.
 */
export const useHostPermissions = ({
    announce,
    client,
    enabled,
    text,
    threadId,
}: {
    announce: (message: string) => void;
    client: () => PermissionClient;
    enabled: boolean;
    text: HostPermissionText;
    threadId: string | undefined;
}): HostPermissionsState => {
    const [live, setLive] = useState<{ requests: HostPermission[]; threadId: string }>();
    const [cards, setCards] = useState<Readonly<Record<string, PermissionCardState>>>({});
    // The requests with an answer out: a second press before the next render sends nothing.
    const [pending] = useState(() => new Set<string>());
    const [lapses] = useState(() => new Map<string, ReturnType<typeof setTimeout>>());
    // The requests waiting now: an answer that settles after its request ended, or after the screen left, changes nothing.
    const waiting = useRef<ReadonlySet<string>>(new Set());

    useEffect(() => {
        if (threadId === undefined || !enabled) {
            return undefined;
        }

        const show = (requests: HostPermission[]) => {
            const ids = new Set(requests.map((request) => request.requestId));
            const added = requests.filter((request) => !waiting.current.has(request.requestId));

            waiting.current = ids;
            setLive({ requests, threadId });
            setCards((current) => Object.fromEntries(Object.entries(current).filter(([id]) => ids.has(id))));

            for (const [id, timer] of lapses) {
                if (ids.has(id)) {
                    continue;
                }

                clearTimeout(timer);
                lapses.delete(id);
            }

            for (const request of added) {
                announce(`${text.asks} ${request.tool}`);
            }
        };
        const stop = watchHostPermissions(client(), threadId, show);

        return () => {
            stop();
            show([]);
        };
        // `client` answers the one client of the app; `announce` and `text` only word what is said.
    }, [enabled, threadId]);

    const requests = enabled && live !== undefined && live.threadId === threadId ? live.requests : [];

    const setCard = (requestId: string, card: PermissionCardState) => {
        setCards((current) => {
            return { ...current, [requestId]: card };
        });
    };

    const answer = async ({ requestId }: HostPermission, choice: PermissionChoice): Promise<void> => {
        if (threadId === undefined || pending.has(requestId) || lapses.has(requestId)) {
            return;
        }

        pending.add(requestId);
        setCard(requestId, { send: "sending" });

        const failure = await answerPermission(client(), { choice, requestId, text, threadId });

        pending.delete(requestId);

        if (!waiting.current.has(requestId)) {
            return;
        }

        if (failure !== undefined) {
            setCard(requestId, { failure, send: "idle" });
            announce(failure);

            return;
        }

        setCard(requestId, { send: "sent" });
        lapses.set(
            requestId,
            setTimeout(() => {
                lapses.delete(requestId);
                setCard(requestId, { failure: text.notTaken, send: "idle" });
                announce(text.notTaken);
            }, SENT_PATIENCE_MS),
        );
    };

    return { answer, cardOf: ({ requestId }) => cards[requestId] ?? IDLE, requests };
};

import { randomUUID } from "expo-crypto";

import { isDefiniteRefusal } from "@/notifications/host-permission-answer";

export type StartResult<R> = { error: unknown; isUnconfirmed: boolean; kind: "failed" } | { kind: "answered"; value: R };

/**
 * The agent starts of the signed-in person, outside the screen: leaving it and coming back must neither let a second start out beside the
 * first, nor forget one whose answer never came. Such a start keeps its id until the server answers it, also through a refusal of a later
 * try (the computer went offline, too many requests), which says nothing about the first: under that id the server finds the first agent.
 */
export const createAgentStarts = (newId: () => string = randomUUID) => {
    const unanswered = new Map<string, string>();
    const listeners = new Set<() => void>();
    let startingKey: string | undefined;
    let session = 0;

    const setStarting = (key: string | undefined): void => {
        startingKey = key;

        for (const listener of listeners) {
            listener();
        }
    };

    return {
        /** A sign-out: the starts are the departed account's. One still out changes nothing when it ends. */
        clear: (): void => {
            session += 1;
            unanswered.clear();
            setStarting(undefined);
        },
        /** Runs `start` under its id, or answers `undefined` when another start is out. Never rejects. */
        run: async <R>(key: string, start: (clientId: string) => Promise<R>): Promise<StartResult<R> | undefined> => {
            if (startingKey !== undefined) {
                return undefined;
            }

            const startedIn = session;
            const clientId = unanswered.get(key) ?? newId();
            let result: StartResult<R>;

            setStarting(key);

            try {
                result = { kind: "answered", value: await start(clientId) };
            } catch (error) {
                result = { error, isUnconfirmed: unanswered.has(key) || !isDefiniteRefusal(error), kind: "failed" };
            }

            if (startedIn === session) {
                if (result.kind === "failed" && result.isUnconfirmed) {
                    unanswered.set(key, clientId);
                } else {
                    unanswered.delete(key);
                }

                setStarting(undefined);
            }

            return result;
        },
        /** The choice being started, if any. */
        startingKey: (): string | undefined => startingKey,
        subscribe: (listener: () => void): () => void => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
    };
};

export const agentStarts = createAgentStarts();

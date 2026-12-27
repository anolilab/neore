import type { LunoraClient } from "@lunora/client";
import { followUpControl } from "@neore/ai/capabilities";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { AddedToTurn, HostSendError, HostSendResult, Steer, SteerDelivery, SteerVerdict } from "@neore/client-runtime";
import { createSteerWords, settleDelivery } from "@neore/client-runtime";
import { randomUUID } from "expo-crypto";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import type { DraftStore } from "../draft-store";
import type { AddPostInput } from "./post-add";
import type { HostRunText } from "./text";

/** The phone's one store of the words it added to a turn: the rules are `@neore/client-runtime`'s, the web's too. Emptied at sign-out. */
export const steerWords = createSteerWords(randomUUID);

type AddPost = (input: AddPostInput) => Promise<HostSendResult>;

export type AddToTurnClient = Pick<LunoraClient, "query" | "subscribe">;

/** How often a call the computer took is read for what the agent did with its words, as the web reads it. */
export const STEER_POLL_MS = 2000;

/** What the row above the box says of the last add. */
export type AddNotice = { error: HostSendError; kind: "refused"; mayBeTaken: boolean } | { kind: "turn_over" } | { kind: "verdict"; verdict: SteerVerdict };

const VERDICT_WORDS = { applied: "addedToTurn", dropped: "notAdded", handed_back: "runsNext" } as const;

/** The words of a notice, in the phone's language. */
export const noticeText = (notice: AddNotice, text: HostRunText): string => {
    switch (notice.kind) {
        case "refused": {
            if (notice.error === "not_allowed") {
                return text.notTypedWords;
            }

            return notice.mayBeTaken ? text.mayBeTaken : text[notice.error];
        }
        case "turn_over": {
            return text.addTurnOver;
        }
        default: {
            return text[VERDICT_WORDS[notice.verdict]];
        }
    }
};

/** `back` after what is already given back. */
const after = (current: string | undefined, back: string): string => {
    if (current === undefined) {
        return back;
    }

    return `${current}\n\n${back}`;
};

/** `back` ahead of what is in the box, which is never changed by it. */
const ahead = (back: string, current: string): string => {
    if (current.trim() === "") {
        return back;
    }

    return `${back}\n\n${current}`;
};

/** The box with what was sent taken off its front: what was typed after it stays. */
const withoutSent = (current: string, words: string): string => {
    if (!current.startsWith(words)) {
        return current;
    }

    return current.slice(words.length).trimStart();
};

/** What the backend says of a steer's call, or nothing when it cannot be read. */
const readDelivery = async (client: () => AddToTurnClient, steer: Steer, threadId: string): Promise<SteerDelivery | undefined> => {
    try {
        return (await client().query(api.acp.remote.getHostSteerDelivery, { callId: steer.callId as string, threadId: threadId as Id<"threads"> })) as SteerDelivery;
    } catch {
        return undefined;
    }
};

/** One add that never rejects: a send that threw (no sign-in to send with) says nothing of whether the backend took it. */
const addSafely = async (post: AddPost, threadId: string, words: string): Promise<AddedToTurn | undefined> => {
    try {
        return await steerWords.add({ send: post, threadId, words });
    } catch {
        return undefined;
    }
};

/** Whether the chat's agent takes words while it works (the computer's report, `followUp: steer`): the same gate as the web's button. */
const useIsTakingWords = (client: () => AddToTurnClient, threadId: string | undefined, isHostTurn: boolean): boolean => {
    const [takes, setTakes] = useState<{ takes: boolean; threadId: string }>();

    useEffect(() => {
        if (threadId === undefined || !isHostTurn) {
            return undefined;
        }

        return client().subscribe(
            api.acp.functions.getThreadCapabilities,
            { threadId },
            (capabilities: Parameters<typeof followUpControl>[0] | undefined) => {
                if (capabilities !== undefined) {
                    setTakes({ takes: followUpControl(capabilities) === "steer", threadId });
                }
            },
            // A failed read leaves the last answer: with none, nothing is offered.
            { onError: () => {} },
        );
        // `client` answers the one client of the app.
    }, [isHostTurn, threadId]);

    return takes !== undefined && takes.threadId === threadId && takes.takes;
};

const useSteersOf = (threadId: string | undefined): ReadonlyArray<Steer> =>
    useSyncExternalStore(
        steerWords.subscribe,
        () => steerWords.steersOf(threadId ?? ""),
        () => steerWords.steersOf(threadId ?? ""),
    );

/**
 * Adding to the turn on the phone ("Add to this turn"): words typed while a coding agent's turn runs go into it, by the web's rules (`createSteerWords`): one request id for the words
 * and their retry, the draft kept until the backend has handed them to the computer, and the call watched for what the agent did with them. Words the computer
 * never took come back as a row above the box, never merged into it unasked. `post` is one `POST /hosts/send`.
 */
export const useAddToTurn = ({
    announce,
    client,
    draft,
    isHostTurn,
    post,
    text,
    threadId,
}: {
    announce: (message: string) => void;
    client: () => AddToTurnClient;
    draft: DraftStore;
    isHostTurn: boolean;
    post: AddPost;
    text: HostRunText;
    threadId: string | undefined;
}) => {
    const isOffered = useIsTakingWords(client, threadId, isHostTurn);
    const steers = useSteersOf(threadId);
    const [isAdding, setIsAdding] = useState(false);
    const [notice, setNotice] = useState<AddNotice>();
    const [givenBack, setGivenBack] = useState<string>();
    const pressed = useRef(false);
    const waiting = steers.filter((steer) => steer.state === "waiting" && steer.callId !== undefined);
    const watched = waiting.map((steer) => steer.id).join(",");

    const tell = (next: AddNotice) => {
        setNotice(next);
        announce(noticeText(next, text));
    };

    useEffect(() => {
        if (threadId === undefined || waiting.length === 0) {
            return undefined;
        }

        const read = async (steer: Steer) => {
            const delivery = await readDelivery(client, steer, threadId);

            // A read that fails is asked again at the next tick.
            if (delivery === undefined) {
                return;
            }

            const settled = settleDelivery(delivery, steer, Date.now(), isHostTurn);

            switch (settled.kind) {
                case "drop": {
                    steerWords.drop(threadId, steer.id);

                    break;
                }
                case "give_back": {
                    steerWords.giveBack(threadId, steer.id);

                    const back = steerWords.mergeReturned(threadId, "");

                    if (back !== undefined) {
                        setGivenBack((current) => after(current, back.text));
                    }

                    break;
                }
                case "verdict": {
                    steerWords.drop(threadId, steer.id);
                    tell({ kind: "verdict", verdict: settled.verdict });

                    break;
                }
                default: {
                    // Still waiting: the next tick reads it again.
                    break;
                }
            }
        };
        const tick = async () => {
            await Promise.all(waiting.map(async (steer) => await read(steer)));
        };
        const timer = setInterval(tick, STEER_POLL_MS);

        return () => clearInterval(timer);
        // The steers to read, and whether the turn still runs, decide what a tick does.
    }, [watched, isHostTurn, threadId]);

    const add = async () => {
        const words = draft.get();

        if (threadId === undefined || pressed.current || words.trim() === "") {
            return;
        }

        pressed.current = true;
        setIsAdding(true);
        setNotice(undefined);

        // Words the person did not type (a suggestion, a share) say so: the server refuses them as a steer, as it does for a message it takes no such words into.
        const from = draft.draftFrom();
        const outcome = await addSafely(async (input) => await post(from === undefined ? input : { ...input, draftFrom: from }), threadId, words);

        pressed.current = false;
        setIsAdding(false);

        if (outcome === undefined) {
            tell({ error: "unreachable", kind: "refused", mayBeTaken: true });
        } else if (outcome.kind === "added") {
            // Only what was sent leaves the box; what was typed since stays.
            draft.set((current) => withoutSent(current, words));
        } else {
            // Not in the turn: the words stay in the box, and what became of the try is said.
            steerWords.drop(threadId, outcome.steerId);
            tell(outcome.kind === "turn_over" ? { kind: "turn_over" } : { error: outcome.error, kind: "refused", mayBeTaken: outcome.mayBeTaken });
        }
    };

    return {
        add,
        /** The props of the composer's "Add to this turn" while a coding agent's turn runs and its computer takes words, else nothing. */
        composerAction: (control: { disabled: boolean; reason: string | undefined }) => {
            if (!isOffered || !isHostTurn) {
                return undefined;
            }

            return { control, isAdding, label: text.addToTurn, onAdd: add };
        },
        dismissGivenBack: () => setGivenBack(undefined),
        givenBack,
        isAdding,
        notice,
        /** Words the computer never took go back into the box only when the person asks: nothing merges them by itself. */
        putBack: () => {
            if (givenBack === undefined) {
                return;
            }

            draft.set((current) => ahead(givenBack, current));
            setGivenBack(undefined);
        },
    };
};

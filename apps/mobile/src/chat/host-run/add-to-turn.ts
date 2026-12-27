import type { LunoraClient } from "@lunora/client";
import { followUpControl } from "@neore/ai/capabilities";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { HostSendError, HostSendResult, Steer, SteerDelivery, SteerVerdict } from "@neore/client-runtime";
import { createSteerWords, settleDelivery, withoutAddedWords } from "@neore/client-runtime";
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
export type AddNotice
    = | { error: HostSendError; kind: "refused"; mayBeTaken: boolean }
        | { kind: "blocked"; reason: string }
        | { kind: "turn_over" }
        | { kind: "verdict"; verdict: SteerVerdict };

const VERDICT_WORDS = { applied: "addedToTurn", dropped: "notAdded", handed_back: "runsNext" } as const;

/** The words of a notice, in the phone's language. */
export const noticeText = (notice: AddNotice, text: HostRunText): string => {
    switch (notice.kind) {
        case "blocked": {
            return notice.reason;
        }
        case "refused": {
            if (notice.error === "not_allowed") {
                return text.notTypedWords;
            }

            return notice.mayBeTaken ? text.mayBeTaken : text[notice.error];
        }
        case "turn_over": {
            // The turn may be one the computer has not started yet, or one whose agent stopped taking words: not necessarily over.
            return text.turn_not_running;
        }
        default: {
            return text[VERDICT_WORDS[notice.verdict]];
        }
    }
};

/** What the row of given-back words says of why they came back. */
export const returnedText = (steer: Pick<Steer, "mayBeTaken" | "reason">, text: HostRunText): string => {
    if (steer.mayBeTaken === true) {
        return text.mayBeTaken;
    }

    return steer.reason !== undefined && Object.hasOwn(text, steer.reason) ? text[steer.reason as keyof HostRunText] : text.notTaken;
};

/** What the backend says of a steer's call, or nothing when it cannot be read. */
const readDelivery = async (client: () => AddToTurnClient, steer: Steer, threadId: string): Promise<SteerDelivery | undefined> => {
    try {
        return (await client().query(api.acp.remote.getHostSteerDelivery, { callId: steer.callId as string, threadId: threadId as Id<"threads"> })) as SteerDelivery;
    } catch {
        return undefined;
    }
};

/** Whether the chat's agent takes words while it works (the computer's report, `followUp: steer`): the same gate as the web's button. */
const useIsTakingWords = (client: () => AddToTurnClient, threadId: string | undefined, isTurnRunning: boolean): boolean => {
    const [takes, setTakes] = useState<{ takes: boolean; threadId: string }>();

    useEffect(() => {
        if (threadId === undefined || !isTurnRunning) {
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
    }, [isTurnRunning, threadId]);

    return isTurnRunning && takes !== undefined && takes.threadId === threadId && takes.takes;
};

const useSteersOf = (threadId: string | undefined): ReadonlyArray<Steer> =>
    useSyncExternalStore(
        steerWords.subscribe,
        () => steerWords.steersOf(threadId ?? ""),
        () => steerWords.steersOf(threadId ?? ""),
    );

/** The words of an earlier add that may be in the turn already, which the box holds: all of it, or a paragraph of it. */
const heldWordsOf = (threadId: string, box: string): string | undefined => {
    if (steerWords.hasAttempt(threadId, box)) {
        return box;
    }

    return steerWords.heldIn(threadId, box);
};

/**
 * Adding to the turn on the phone ("Add to this turn"): words typed while a coding agent's turn runs go into it, by the web's rules (`createSteerWords`): one request
 * id for the words and their retry, the box kept until the backend has handed them to the computer, and the call watched for what the agent did with them. Words
 * that may already be in the turn go out again alone under their id, whichever button is pressed. Words the computer never took wait in the store for the person
 * (`returned`): they are never merged into the box unasked, and a chat that is left keeps them.
 */
export const useAddToTurn = ({
    announce,
    client,
    control,
    draft,
    isStageRunning,
    isTurnRunning,
    post,
    text,
    threadId,
}: {
    announce: (message: string) => void;
    client: () => AddToTurnClient;
    /** The composer's write control: off while offline or while a connection is checked. */
    control: { disabled: boolean; reason: string | undefined };
    draft: DraftStore;
    /** The computer has the turn running (not only accepted): words can be taken into it. */
    isStageRunning: boolean;
    /** A coding agent's turn is running or being set up in the chat. */
    isTurnRunning: boolean;
    post: AddPost;
    text: HostRunText;
    threadId: string | undefined;
}) => {
    const isOffered = useIsTakingWords(client, threadId, isTurnRunning) && isStageRunning;
    const steers = useSteersOf(threadId);
    const [isAdding, setIsAdding] = useState(false);
    const [notice, setNotice] = useState<AddNotice>();
    // The press in flight, and the words it sends: those words are not part of the box that is kept for the chat meanwhile.
    const pressed = useRef<string | undefined>(undefined);
    const isMounted = useRef(true);
    const endedAt = useRef<number | undefined>(undefined);
    // What an add reads when it runs, which may be after a review: the last render's, not the one that opened the review.
    const latest = useRef({ control, isOffered });
    const waiting = steers.filter((steer) => steer.state === "waiting" && steer.callId !== undefined);
    const returned = steers.filter((steer) => steer.state === "returned");
    const watched = waiting.map((steer) => steer.id).join(",");

    useEffect(() => {
        latest.current = { control, isOffered };
    });

    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;
        };
    }, []);

    // When the turn was last seen to stop: a computer says what became of words that did not go in only after it, so a call is read a while longer.
    useEffect(() => {
        endedAt.current = isTurnRunning ? undefined : endedAt.current ?? Date.now();
    }, [isTurnRunning]);

    // Words typed over or deleted are not the retry of an earlier add: its id goes with them. Not while an add is out, and not at mount, before the saved draft is back.
    useEffect(() => {
        if (threadId === undefined) {
            return undefined;
        }

        return draft.subscribe(() => {
            if (pressed.current === undefined) {
                steerWords.forgetOthers(threadId, draft.get().trim());
            }
        });
    }, [draft, threadId]);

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
            const settled = settleDelivery(delivery, steer, Date.now(), { endedAt: endedAt.current, isRunning: isTurnRunning });

            switch (settled.kind) {
                case "drop": {
                    steerWords.drop(threadId, steer.id);

                    break;
                }
                case "give_back": {
                    steerWords.giveBack(threadId, steer.id);

                    break;
                }
                case "verdict": {
                    steerWords.drop(threadId, steer.id);
                    tell({ kind: "verdict", verdict: settled.verdict });

                    break;
                }
                default: {
                    // Still waiting, or not readable now: the next tick reads it again.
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
    }, [watched, isTurnRunning, threadId]);

    const add = async () => {
        const box = draft.get().trim();

        if (box === "" || threadId === undefined || pressed.current !== undefined) {
            return;
        }

        // Judged now, not when the button was drawn or the review opened: the turn may have ended, or the connection gone, since.
        if (latest.current.control.disabled) {
            tell({ kind: "blocked", reason: latest.current.control.reason ?? text.offline });

            return;
        }

        // Words that may be in the turn already go out again alone under their id, wherever the box holds them; the rest of the box is another message.
        const held = heldWordsOf(threadId, box);

        if (held === undefined && !latest.current.isOffered) {
            tell({ kind: "turn_over" });

            return;
        }

        const words = held ?? box;

        pressed.current = words;
        setIsAdding(true);
        setNotice(undefined);

        // Words the person did not type (a suggestion, a share) say so: the server refuses them as a steer, as it does for a message it takes no such words into.
        const from = draft.draftFrom();
        const outcome = await steerWords.add({ send: async (input) => await post(from === undefined ? input : { ...input, draftFrom: from }), threadId, words });

        pressed.current = undefined;
        setIsAdding(false);

        if (outcome.kind === "added") {
            // Only what was sent leaves the box; what was typed since stays.
            draft.set((current) => withoutAddedWords(current, words));

            return;
        }

        // The box that held them is gone: they wait for the person in the store, with why, not in a draft that was not saved with them. Words the person did not
        // type (a suggestion, a share) are not kept: the store has no mark to carry, and they would come back as typed ones.
        if (!isMounted.current) {
            if (from !== undefined) {
                steerWords.drop(threadId, outcome.steerId);

                return;
            }

            const reason = outcome.kind === "turn_over" ? "turn_not_running" : outcome.error;

            steerWords.giveBack(threadId, outcome.steerId, reason, outcome.kind === "refused" && outcome.mayBeTaken);

            return;
        }

        // Not in the turn: the words stay in the box (and are kept for the chat again: what was kept while the request was out left them out), and what became of the try is said.
        steerWords.drop(threadId, outcome.steerId);
        draft.touch();
        tell(outcome.kind === "turn_over" ? { kind: "turn_over" } : { error: outcome.error, kind: "refused", mayBeTaken: outcome.mayBeTaken });
    };

    return {
        add,
        /** The props of the composer's "Add to this turn" while a coding agent's turn runs and its computer takes words, else nothing. */
        composerAction: () => {
            if (!isOffered) {
                return undefined;
            }

            return { control, isAdding, label: text.addToTurn, onAdd: add };
        },
        dismissNotice: () => setNotice(undefined),
        /** Drops the words that came back, ids included. */
        dismissReturned: () => {
            if (threadId !== undefined) {
                steerWords.discardReturned(threadId);
            }
        },
        /** Whether the box holds words that may be in the turn already, which Send must not send inside a new message. */
        hasHeld: () => threadId !== undefined && heldWordsOf(threadId, draft.get().trim()) !== undefined,
        /** The words of an add in flight, which the box that is kept for the chat leaves out. */
        inFlight: () => pressed.current,
        notice,
        /** Words the computer never took, in the order they were sent, with why: kept for the person until they put them back or let them go. */
        putBack: () => {
            if (threadId === undefined) {
                return;
            }

            const merged = steerWords.mergeReturned(threadId, draft.get());

            if (merged !== undefined) {
                draft.set(merged.text);
            }
        },
        returned: returned.length === 0 ? undefined : { reason: returnedText(returned[0] as Steer, text), words: returned.map((steer) => steer.words).join("\n\n") },
        /** Words that may be in the turn already go out again alone under their id on Send too, never inside a new message; anything else is an ordinary send. */
        sendOrAdd: (ordinary: () => void): Promise<void> | undefined => {
            if (threadId !== undefined && heldWordsOf(threadId, draft.get().trim()) !== undefined) {
                return add();
            }

            ordinary();

            return undefined;
        },
    };
};

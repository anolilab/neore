import type { HeldSecret } from "@neore/ai/utils";
import { containsSecret, withSecretLine } from "@neore/ai/utils";
import { useEffect, useRef, useState } from "react";

import { appendTranscript } from "@/voice/voice-input";

import type { DraftStore } from "../draft-store";
import type { SecretDecision } from "./held-secrets";
import { heldSecrets } from "./secret-store";

interface Review {
    /** What goes out once every secret is decided: the message (`send`), or the words added to the running turn (`add`). Both are a send of the draft, judged alike. */
    action: "add" | "send";
    /** Whether the message goes out once every secret is decided. */
    isSending: boolean;
    missing: string[];
    /** Where this message's secrets were saved before the review opened. */
    savedPlaces: string[];
    /** None, with nothing missing, for a secret the person adds by hand. */
    secrets: HeldSecret[];
}

/**
 * Keeps secrets out of the message box and out of what is sent. One that came in with a paste, a share or a dictation never enters the
 * draft, a typed one leaves it when Send is pressed, and a press on Send with any left opens the review instead; the message goes out when
 * every one is decided.
 */
export const useComposerSecrets = ({
    draft,
    isShown,
    onAdd,
    onSend,
}: {
    draft: DraftStore;
    isShown: boolean;
    /** Adds the draft to the turn that runs: a second action beside Send, after the same review. Unset where nothing can be added. */
    onAdd?: () => void;
    onSend: () => void;
}) => {
    const [held] = useState(() => heldSecrets.create());
    const [review, setReview] = useState<Review>();
    /** Words that arrived behind an open review: nobody has read them, so they are not part of what it sends. */
    const waiting = useRef<string[]>([]);
    const isReviewing = useRef(false);

    useEffect(() => {
        const close = heldSecrets.open(held);
        const unsubscribe = draft.subscribe(() => held.follow(draft.get()));

        // A shared text is in the box before anybody typed.
        draft.set((current) => held.hold(current));

        return () => {
            unsubscribe();
            close();
        };
    }, [draft, held]);

    const show = (next: Review) => {
        isReviewing.current = true;
        setReview(next);
    };
    /** Opens the review of every secret in the draft, and tells whether there is one to decide. */
    const hasOpened = (isSending: boolean, action: Review["action"] = "send"): boolean => {
        draft.set((current) => held.hold(current));

        const { missing, secrets } = held.read(draft.get());

        if (missing.length === 0 && secrets.length === 0) {
            return false;
        }

        show({ action, isSending, missing, savedPlaces: held.savedPlaces(), secrets });

        return true;
    };
    const addWords = (heard: string) => draft.set((current) => held.hold(appendTranscript(current, heard)));
    const close = () => {
        isReviewing.current = false;
        setReview(undefined);

        const heard = waiting.current;

        waiting.current = [];

        for (const words of heard) {
            addWords(words);
        }
    };

    // Another screen is in front (an alert's chat): the review would lie over it, and send into the chat behind.
    useEffect(() => {
        if (!isShown && isReviewing.current) {
            close();
        }
        // `close` only touches refs, the draft and a state setter.
    }, [isShown]);

    return {
        add: () => show({ action: "send", isSending: false, missing: [], savedPlaces: held.savedPlaces(), secrets: [] }),
        /** Adds the draft to the turn that runs, once every secret in it is decided, exactly as Send sends it. */
        addToTurn: () => {
            if (!hasOpened(true, "add")) {
                onAdd?.();
            }
        },
        /** What a change of the box may put in the draft. */
        change: (next: string): string => held.holdChange(next, draft.get()),
        close,
        done: () => {
            // Read again: only what the person decided goes out, and what arrived meanwhile waits until it has.
            if (review?.isSending === true) {
                if (hasOpened(true, review.action)) {
                    return;
                }

                if (review.action === "add") {
                    onAdd?.();
                } else {
                    onSend();
                }
            }

            close();
        },
        /** Words the person said: they join the draft, or wait while a review is open. */
        hear: (heard: string) => {
            if (isReviewing.current) {
                waiting.current.push(heard);
            } else {
                addWords(heard);
            }
        },
        open: () => {
            hasOpened(false);
        },
        read: held.read,
        review,
        send: () => {
            if (!hasOpened(true)) {
                onSend();
            }
        },
        settle: (id: string, decision: SecretDecision, value: string) => {
            if (id !== "") {
                draft.set(held.settle(draft.get(), id, decision));
            } else if (decision !== "typed") {
                // Added by hand: it stands nowhere in the draft, unless the person also typed it there.
                held.keep(decision);
                draft.set(withSecretLine(draft.get(), containsSecret(value) ? [value, value.trim()] : [], decision.line));
            }
        },
        /** The draft as it may be written to disk: tokens for every secret, no value. */
        storable: held.forStorage,
    };
};

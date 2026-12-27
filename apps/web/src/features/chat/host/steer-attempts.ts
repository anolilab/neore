import { createSteerWords } from "@neore/client-runtime";
import { useSyncExternalStore } from "react";

import { onSessionSwitchClear } from "../split/composer-drafts";

/**
 * Words sent into the turn that runs ("Add to this turn"), by thread and beyond the box: the rules are `@neore/client-runtime`'s `createSteerWords`, shared with the
 * phone. This is the web's one store of them, cleared when the account goes, like `split/direct-sends.ts`.
 */
const steerWords = createSteerWords(() => crypto.randomUUID());

// eslint-disable-next-line unicorn/no-top-level-side-effects -- registers the store's emptying at an account switch, once, when the module loads
onSessionSwitchClear((phase) => {
    if (phase === "after") {
        steerWords.clear();
    }
});

/** Sends words into the thread's turn and keeps what became of them (`createSteerWords`'s `add`). */
export const addToTurn = steerWords.add;
export const beginSteer = steerWords.begin;
export const dropSteer = steerWords.drop;
export const forgetOtherSteerAttempts = steerWords.forgetOthers;
export const hasSteerAttempt = steerWords.hasAttempt;
export const heldSteerWords = steerWords.heldIn;
export const mergeReturnedSteers = steerWords.mergeReturned;
export const returnSteer = steerWords.giveBack;
export const settleSteerRequest = steerWords.settle;
export const steerRequestId = steerWords.requestId;
export const steersOf = steerWords.steersOf;
export const trackSteer = steerWords.track;

/** The thread's steers, in the order they were sent. */
export const useSteers = (threadId: string) =>
    useSyncExternalStore(
        steerWords.subscribe,
        () => steerWords.steersOf(threadId),
        () => steerWords.steersOf(threadId),
    );

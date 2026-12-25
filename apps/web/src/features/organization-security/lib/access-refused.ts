/**
 * Whether an organization refuses this browser's sign-in (`ORGANIZATION_ACCESS_REFUSED`, `backend/lunora/organization-security/`).
 * The backend answers every call of such a sign-in with a 403, so the one place that sees them all is the `fetch` the backend
 * client and its socket ticket go through; the app then shows one screen (`access-gate.tsx`) instead of an error in every list.
 * The screen reloads the page once the sign-in was made good, so nothing takes the mark back.
 */
import { watchAccessRefusal } from "@neore/client-runtime";
import { useSyncExternalStore } from "react";

const state = { refused: false };
const listeners = new Set<() => void>();

const markRefused = () => {
    // One process serves every visitor on the server: nothing about one of them may be kept there.
    if (state.refused || globalThis.window === undefined) {
        return;
    }

    state.refused = true;

    for (const listener of listeners) {
        listener();
    }
};

const subscribe = (listener: () => void) => {
    listeners.add(listener);

    return () => {
        listeners.delete(listener);
    };
};

export const useAccessRefused = (): boolean =>
    useSyncExternalStore(
        subscribe,
        () => state.refused,
        () => false,
    );

/** `fetchImpl`, raising the screen on the first answer that is that refusal. */
export const withAccessRefusedMark = (fetchImpl: typeof fetch): typeof fetch => watchAccessRefusal(fetchImpl, markRefused);

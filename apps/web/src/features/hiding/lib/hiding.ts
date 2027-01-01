/**
 * Whether private details are covered on this screen, for a person who shares it. One entry in this device's storage: read on the
 * first client render, so nothing is drawn before it is known, and shared with the other tabs. Small on purpose: it is part of the
 * first load. What draws the covers and the sign is loaded only while hiding is on (`components/private.tsx`, `hiding-gate.tsx`).
 */
import { useSyncExternalStore } from "react";

export const HIDING_KEY = "neore:hide-while-sharing";

const ON = "1";
const listeners = new Set<() => void>();
const state: { isOn?: boolean } = {};

const readStored = (): boolean => {
    try {
        return globalThis.localStorage.getItem(HIDING_KEY) === ON;
    } catch {
        // No storage in this browser: nothing was ever kept, so nothing asks for a cover.
        return false;
    }
};

const change = (isOn: boolean): void => {
    if (state.isOn === isOn) {
        return;
    }

    state.isOn = isOn;

    for (const listener of listeners) {
        listener();
    }
};

/** For code outside React; the server renders for no device, so it never hides. */
export const isHiding = (): boolean => {
    if (import.meta.env.SSR) {
        return false;
    }

    state.isOn ??= readStored();

    return state.isOn;
};

export const setHiding = (isOn: boolean): void => {
    try {
        if (isOn) {
            globalThis.localStorage.setItem(HIDING_KEY, ON);
        } else {
            globalThis.localStorage.removeItem(HIDING_KEY);
        }
    } catch {
        // Not kept past this page, but in force on it.
    }

    change(isOn);
};

/** Another tab changed it (`key` is null when that tab emptied the whole storage). */
const onStorage = ({ key }: StorageEvent): void => {
    if (key === HIDING_KEY || key === null) {
        change(readStored());
    }
};

export const subscribeToHiding = (listener: () => void): (() => void) => {
    if (listeners.size === 0) {
        globalThis.addEventListener("storage", onStorage);
    }

    listeners.add(listener);

    return () => {
        listeners.delete(listener);

        if (listeners.size === 0) {
            globalThis.removeEventListener("storage", onStorage);
        }
    };
};

/** Read while hydrating too: the server never has a private value to draw, so there is no server markup to match. */
export const useHiding = (): boolean => useSyncExternalStore(subscribeToHiding, isHiding, isHiding);

/** Gives the value, or its stand-in while hiding. For a string that goes where no cover can: a label, a sentence, a toast. */
export type StandIn = <V, S>(value: V, standIn: S) => S | V;

const cover: StandIn = (_value, standIn) => standIn;
/** Asks when it is called: hiding can start between the render a callback was made in and the callback. */
const coverIfHiding: StandIn = (value, standIn) => (isHiding() ? standIn : value);

/** The {@link StandIn} of a component. Another function in each state: the React Compiler keeps what was made with an unchanged one. */
export const useStandIn = (): StandIn => (useHiding() ? cover : coverIfHiding);

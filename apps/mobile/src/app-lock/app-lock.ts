import { createSerialQueue } from "../lib/serial-queue";
import type { LockSetting } from "./lock-setting";
import { APP_LOCK_KEY, lockValue, parseLockValue } from "./lock-setting";

/** `noScreenLock`: the phone has neither biometrics nor a passcode, PIN or pattern to ask for. */
export type AskOutcome = "failed" | "noScreenLock" | "passed";

/** Why a change of the setting was not made; `failed`: the person was not recognized, or closed the prompt. */
export type ChangeOutcome = "changed" | "failed" | "noScreenLock" | "notSaved";

interface AppLockOptions {
    /** The system's prompt: biometrics, with the phone's own passcode as the way around them. */
    ask: (reason: "change" | "unlock") => Promise<AskOutcome>;
    now?: () => number;
    store: { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void> };
}

export interface AppLockState {
    /** The system's prompt is up. */
    isAsking: boolean;
    /** The app is not in front, with the lock on: what it shows is covered, so the app switcher's picture holds no chat. */
    isCovered: boolean;
    /** `undefined` until it was read. */
    setting: LockSetting | undefined;
    /** `loading`: it is not known yet whether there is a lock, so nothing may be shown. */
    status: "loading" | "locked" | "open";
}

/** What another app or a system screen opened from here (the camera, a picker, a permission prompt) may take before the app asks again, whatever the delay is. */
export const HAND_OFF_MS = 2 * 60_000;

const MINUTE_MS = 60_000;

/**
 * The lock on the whole app, for this phone. It asks at every launch, and when the app comes back after being out of sight for the
 * chosen time. A setting that cannot be read counts as a lock. A phone whose own screen lock was taken away since opens: taking it
 * away needed the passcode, and nothing is left to ask for.
 */
export const createAppLock = ({ ask, now = Date.now, store }: AppLockOptions) => {
    const inOrder = createSerialQueue();
    const listeners = new Set<() => void>();
    let state: AppLockState = { isAsking: false, isCovered: false, setting: undefined, status: "loading" };
    let isInFront = true;
    let isInBackground = false;
    // When the app went out of sight, while it was open.
    let leftAt: number | undefined;
    // The app asks by itself once a launch and once a return. A prompt that was closed is opened again by the person.
    let isAskOwed = true;
    let handOffs = 0;
    let wasHandedOff = false;

    const write = (next: Partial<AppLockState>): void => {
        state = { ...state, ...next };

        for (const listener of listeners) {
            listener();
        }
    };

    /** Locks an app that was out of sight for longer than it may be. A clock that was set back counts as too long. */
    const settleAbsence = (): void => {
        if (leftAt === undefined || state.status !== "open" || state.setting?.isOn !== true) {
            return;
        }

        const away = now() - leftAt;
        const delay = state.setting.delay * MINUTE_MS;

        if (away < 0 || away >= (wasHandedOff ? Math.max(delay, HAND_OFF_MS) : delay)) {
            leftAt = undefined;
            write({ status: "locked" });
        }
    };

    const leave = (): void => {
        leftAt ??= now();
        isAskOwed = true;
        wasHandedOff = handOffs > 0;

        // At once when it asks every time, not on the return: the screen would show for a moment before the lock.
        if (!wasHandedOff) {
            settleAbsence();
        }
    };

    const askOnce = async (reason: "change" | "unlock"): Promise<AskOutcome> => {
        write({ isAsking: true });

        try {
            return await ask(reason);
        } catch (error) {
            console.warn("The phone could not ask for its owner.", error);

            return "failed";
        } finally {
            write({ isAsking: false });
        }
    };

    const unlock = async (): Promise<void> => {
        if (state.isAsking || state.status !== "locked") {
            return;
        }

        isAskOwed = false;

        const outcome = await askOnce("unlock");

        if (outcome !== "failed") {
            leftAt = undefined;
            write({ status: "open" });
        }
    };

    const askIfOwed = async (): Promise<void> => {
        if (isAskOwed && isInFront) {
            await unlock();
        }
    };

    return {
        /** Asks at a launch, unless the app is not in front yet: then it asks as it comes there. */
        askIfOwed,

        get: (): AppLockState => state,

        /** Runs `work`, which takes the person out of the app and back (the camera, a picker): coming back from it is no return after an absence. */
        handOff: async <T>(work: () => Promise<T>): Promise<T> => {
            handOffs += 1;

            try {
                return await work();
            } finally {
                handOffs -= 1;
            }
        },

        /** Reads the setting. The app is locked by it at every launch. */
        load: async (): Promise<void> => {
            if (state.setting !== undefined) {
                return;
            }

            let setting: LockSetting;

            try {
                setting = parseLockValue(await store.getItem(APP_LOCK_KEY));
            } catch (error) {
                console.warn("Could not read the app lock's setting.", error);
                setting = { delay: 0, isOn: true };
            }

            write({ isCovered: setting.isOn && !isInFront, setting, status: setting.isOn ? "locked" : "open" });
        },

        /** The app's place on the phone, as React Native reports it. Resolves once a prompt it opened has been answered. */
        moved: async (next: string): Promise<void> => {
            isInFront = next === "active";
            isInBackground = next === "background";

            // The passcode screen of an Android phone is another app's: neither a leaving nor a return.
            if (state.isAsking) {
                return;
            }

            const isOn = state.setting?.isOn === true;

            if (next === "background") {
                leave();
            }

            write({ isCovered: isOn && !isInFront });

            if (!isInFront) {
                return;
            }

            settleAbsence();
            leftAt = undefined;
            await askIfOwed();
        },

        /** Nobody is signed in: there is nothing to keep from anyone, and the next sign-in is its own proof. */
        open: (): void => {
            leftAt = undefined;

            if (state.status === "locked") {
                write({ status: "open" });
            }
        },

        /** Changes the lock, once the phone's owner is known: whoever was handed the open phone cannot turn it off. */
        set: async (setting: LockSetting): Promise<ChangeOutcome> => {
            if (state.isAsking) {
                return "failed";
            }

            const outcome = await askOnce("change");

            // The person left the app with the prompt up, which `moved` took for the prompt's own doing.
            if (outcome === "failed" && isInBackground) {
                leave();
                write({ isCovered: state.setting?.isOn === true });
            }

            // A lock nothing can open must not be turned on; turning one off that nothing guards any more is fine.
            if (outcome === "failed" || (outcome === "noScreenLock" && setting.isOn)) {
                return outcome;
            }

            try {
                await inOrder(async () => await store.setItem(APP_LOCK_KEY, lockValue(setting)));
            } catch (error) {
                console.warn("Could not save the app lock's setting.", error);

                return "notSaved";
            }

            write({ setting });

            return "changed";
        },

        subscribe: (listener: () => void): () => void => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },

        unlock,

        /** Resolves once the app is open: what an alert's button asks for waits for the phone's owner, as the chats do. */
        untilOpen: async (): Promise<void> => {
            settleAbsence();

            if (state.status === "open") {
                return;
            }

            await new Promise<void>((resolve) => {
                const listener = (): void => {
                    if (state.status !== "open") {
                        return;
                    }

                    listeners.delete(listener);
                    resolve();
                };

                listeners.add(listener);
            });
        },
    };
};

export type AppLock = ReturnType<typeof createAppLock>;

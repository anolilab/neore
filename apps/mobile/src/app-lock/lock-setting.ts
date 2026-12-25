/** How long the app may be out of sight before it asks again, in minutes. 0: every time. */
export const LOCK_DELAYS = [0, 1, 5, 15, 60] as const;

export type LockDelay = (typeof LOCK_DELAYS)[number];

export interface LockSetting {
    delay: LockDelay;
    isOn: boolean;
}

export const LOCK_OFF: LockSetting = { delay: 0, isOn: false };

/** The key in the phone's secure store, where the app keeps its settings. */
export const APP_LOCK_KEY = "neore.mobile.app-lock";

const OFF_VALUE = "off";

const isDelay = (value: number): value is LockDelay => (LOCK_DELAYS as ReadonlyArray<number>).includes(value);

export const lockValue = ({ delay, isOn }: LockSetting): string => {
    if (!isOn) {
        return OFF_VALUE;
    }

    return String(delay);
};

/** Off when never chosen. A value this app never writes is a lock whose delay is lost, not no lock: it asks every time. */
export const parseLockValue = (value: string | null): LockSetting => {
    if (value === null || value === OFF_VALUE) {
        return LOCK_OFF;
    }

    const delay = Number(value);

    return { delay: isDelay(delay) ? delay : 0, isOn: true };
};

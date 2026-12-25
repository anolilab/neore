/** The wait after a run (`waitAfterRunMinutes`), as the form edits it and as the board words it: an amount of one unit. */

export const WAIT_UNITS = ["minutes", "hours", "days"] as const;

export type WaitUnit = (typeof WAIT_UNITS)[number];

const MINUTES_IN: Readonly<Record<WaitUnit, number>> = { days: 24 * 60, hours: 60, minutes: 1 };

/** The backend's range (`backend/lunora/tasks/logic.ts`), which has the final word. */
export const MIN_WAIT_MINUTES = 15;
export const MAX_WAIT_MINUTES = 365 * 24 * 60;

/** What a new wait starts at. */
export const DEFAULT_WAIT_MINUTES = 60;

/** The wait in the largest unit that divides it: 90 minutes stay minutes, 120 are 2 hours. */
export const waitParts = (minutes: number): { amount: number; unit: WaitUnit } => {
    const unit = WAIT_UNITS.findLast((candidate) => minutes % MINUTES_IN[candidate] === 0) ?? "minutes";

    return { amount: minutes / MINUTES_IN[unit], unit };
};

export const waitMinutes = (amount: number, unit: WaitUnit): number => amount * MINUTES_IN[unit];

export const isValidWait = (minutes: number): boolean => Number.isSafeInteger(minutes) && minutes >= MIN_WAIT_MINUTES && minutes <= MAX_WAIT_MINUTES;

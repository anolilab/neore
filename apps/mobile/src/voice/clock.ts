const twoDigits = (value: number): string => String(value).padStart(2, "0");

/** Seconds as a recording's time: `1:05`. */
export const clockOf = (seconds: number): string => `${String(Math.floor(seconds / 60))}:${twoDigits(seconds % 60)}`;

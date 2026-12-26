/** How long an organization may let a sign-in last, in hours: a working day, a day, …, a month. Without a limit it lasts as long as it is used: 7 days after the last time. */
export const SESSION_MAX_HOURS: ReadonlyArray<number> = [8, 12, 24, 72, 168, 336, 720];

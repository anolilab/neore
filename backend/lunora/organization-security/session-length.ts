/** How long an organization may let a sign-in last, in hours: a working day, a day, …, a month. Without a limit it lasts as long as it is used: 7 days after the last time. */
export const SESSION_MAX_HOURS = [8, 12, 24, 72, 168, 336, 720] as const;

export type SessionMaxHours = (typeof SESSION_MAX_HOURS)[number];

export const isSessionMaxHours = (hours: number): hours is SessionMaxHours => (SESSION_MAX_HOURS as ReadonlyArray<number>).includes(hours);

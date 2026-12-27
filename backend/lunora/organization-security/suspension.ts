/**
 * Whether an administrator's suspension of an account still stands. One without an end, or with one that cannot be read, does. The count of
 * suspended accounts asks the same as a filter (`auth/admin.ts`). No imports: every access check asks it.
 */
export const isSuspended = (user: { banExpires?: Date | number | null; banned?: boolean | null }, now: number): boolean =>
    Boolean(user.banned) && !(user.banExpires !== undefined && user.banExpires !== null && user.banExpires.valueOf() < now);

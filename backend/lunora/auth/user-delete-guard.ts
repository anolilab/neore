/**
 * No better-auth user delete without neore's account deletion.
 *
 * better-auth's `internalAdapter.deleteUser` removes the `user`, `session` and `account` rows and nothing else: threads,
 * files, billing and the rest on the user's shard stay behind with no owner. Neore deletes an account through
 * `gdpr.requestAccountDeletion` and the admin cleanup, and both remove the `user` row through Lunora (`ctx.db.delete`),
 * never through better-auth, so no neore path needs better-auth's delete. The only other caller is the anonymous
 * plugin's cleanup of a guest once it converts (its rows move by `lib/account-merge.ts`).
 *
 * Two doors lead to that delete, and both are shut here:
 *  - the admin plane's `removeUser` (`/_lunora/admin/auth/users/remove`, root `LUNORA_ADMIN_TOKEN`), replaced by
 *    {@link withoutAdminRemoveUser}; it would otherwise delete members, passkeys and keys before reaching the hook;
 *  - anything else (`/api/auth/admin/remove-user` for an admin, a plugin, a future route), by the
 *    `databaseHooks.user.delete.before` hook ({@link refuseUserDelete}).
 */
import { APIError } from "better-auth/api";
// The runtime's own class: its admin plane re-throws only that one (anything else becomes a generic 500 "operation failed").
import { LunoraError } from "lunorash/runtime";

export const USER_DELETE_REFUSED = "USER_DELETE_USE_ACCOUNT_DELETION";

const REFUSAL = "A user is deleted through the account deletion (gdpr.requestAccountDeletion), never by removing the better-auth user alone.";

/** The anonymous plugin deletes a guest right after `onLinkAccount`; the allowance is one use and short. */
const GUEST_ALLOWANCE_MS = 60_000;

/** Guest id → expiry. Server memory only: nothing a request carries can add to it. */
const guestAllowances = new Map<string, number>();

/** Called by the anonymous plugin's `onLinkAccount`, in the request that converts the guest, for the one delete that follows it. */
export const allowGuestDelete = (anonymousUser: { user: { id: unknown } }, newUser: { user: { id: unknown; isAnonymous?: unknown } }): void => {
    const guestId = String(anonymousUser.user.id);
    const now = Date.now();

    for (const [id, expiresAt] of guestAllowances) {
        if (expiresAt <= now) {
            guestAllowances.delete(id);
        }
    }

    // The plugin deletes the guest only when the new user is another, real one; an allowance for any other case would linger.
    if (String(newUser.user.id) !== guestId && newUser.user.isAnonymous !== true) {
        guestAllowances.set(guestId, now + GUEST_ALLOWANCE_MS);
    }
};

/** `databaseHooks.user.delete.before`: let a converted guest go, refuse every other user. */
export const refuseUserDelete = async (user: { id: unknown }): Promise<void> => {
    const guestId = String(user.id);
    const expiresAt = guestAllowances.get(guestId);

    if (expiresAt !== undefined) {
        guestAllowances.delete(guestId);

        if (expiresAt > Date.now()) {
            return;
        }
    }

    throw new APIError("FORBIDDEN", { code: USER_DELETE_REFUSED, message: REFUSAL });
};

/** The admin plane with `removeUser` refused up front, before it deletes anything; every other action is the one Lunora built. */
export const withoutAdminRemoveUser = <TAdmin extends object>(authAdmin: TAdmin): TAdmin =>
    ({
        ...authAdmin,
        removeUser: async () => {
            throw new LunoraError(REFUSAL, {
                code: USER_DELETE_REFUSED,
                status: 403,
                why: "A better-auth user delete leaves the account's data, billing and files behind.",
            });
        },
    }) as TAdmin;

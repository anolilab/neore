/**
 * The password to send with a two-factor change. An account without one sends none (the server asks for a recent sign-in or a code
 * instead, `backend/lunora/auth/organization-access-guard.ts`), which better-auth's client type cannot say: it knows only the
 * plugin's default, where the password is required.
 */
const twoFactorPassword = (hasPassword: boolean, password: string): string => (hasPassword ? password : (undefined as unknown as string));

export default twoFactorPassword;

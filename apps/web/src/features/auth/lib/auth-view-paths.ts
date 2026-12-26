const authViewPaths = {
    ACCEPT_INVITATION: "accept-invitation",
    API_KEYS: "apiKeys",
    CALLBACK: "callback",
    CONVERT_ACCOUNT: "convert-account",
    EMAIL_OTP: "email-otp",
    FORGOT_PASSWORD: "forgot-password",
    MAGIC_LINK: "magicLink",
    MEMBERS: "members",
    ORGANIZATION: "organization",
    ORGANIZATIONS: "organizations",
    RECOVER_ACCOUNT: "recover-account",
    RESET_PASSWORD: "resetPassword",
    SECURITY: "security",
    SETTINGS: "settings",
    SIGN_IN: "sign-in",
    SIGN_OUT: "sign-out",
    SIGN_UP: "sign-up",
    TWO_FACTOR: "two-factor",
};

/** On the sign-out page's address when signing out is what the person asked for, not a step of something else (deleting the account). */
export const SIGN_OUT_CHOSEN = "chosen";

/** The page that looks an organization's identity provider up by address, and shows why one refused. The backend sends people there too. */
export const SSO_PATH = "/auth/sso";

/** The page after a chosen sign-out. */
export const SIGNED_OUT_PATH = "/auth/signed-out";

/**
 * The query string for a link to another auth view: the current page's, plus `redirectTo` when the form was given
 * one. The sign-in prompt over a chat passes the chat's URL, so the forgot-password, magic-link and email-code
 * pages it links to still come back to that chat (`use-success-transition.ts` reads `redirectTo` from the search).
 */
export const authViewSearch = (redirectTo?: string): string => {
    const search = globalThis.location?.search ?? "";

    if (!redirectTo) {
        return search;
    }

    const parameters = new URLSearchParams(search);

    parameters.set("redirectTo", redirectTo);

    return `?${parameters.toString()}`;
};

export type AuthViewPaths = typeof authViewPaths;
export type AuthView = keyof AuthViewPaths;

export default authViewPaths;

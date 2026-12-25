/**
 * What an organization asks of its members' sign-ins, and how one sign-in is judged against it. Pure: the rows come from
 * `access-reader.ts` (the Worker, over D1) or `access-rows.ts` (a procedure, over `ctx.db`), so every way in gets one answer.
 *
 * The rules hold for the whole account, not only while the organization is the active one: a member's own chats of the
 * organization live among their other chats, so a sign-in that may read the account may read them.
 */

/** `strong`: a second factor, or single sign-on. */
export const SIGN_IN_RULES = ["strong"] as const;

export type SignInRule = (typeof SIGN_IN_RULES)[number];

/** The rules of one organization the person belongs to. */
export interface OrganizationRules {
    organizationId: string;
    organizationName: string;
    signInRule?: SignInRule;
}

/** What proved the second factor: a code from the authenticator app (or a backup code), or a passkey that checked the person. */
export type SecondFactorKind = "passkey" | "totp";

/** `session.signInMethod` of the installation's own identity provider (`OIDC_*`, `auth.ts`). */
export const INSTALLATION_SSO_METHOD = "oidc";

/** One sign-in, as its `session` row says it was made. */
export interface SessionSignIn {
    impersonated: boolean;
    kind: "session";
    secondFactorKind?: SecondFactorKind;
    signInMethod?: string;
}

/**
 * A credential nobody signs in with again (an API key, a paired computer): there is no second factor to ask for, so the
 * account behind it must be one that could pass the rule.
 */
export interface CredentialSignIn {
    /** The account is linked to the installation's identity provider. */
    hasInstallationSso: boolean;
    /** The account holds a passkey. */
    hasPasskey: boolean;
    kind: "credential";
}

export type SignIn = CredentialSignIn | SessionSignIn;

/** `two_factor`: enter a code. `two_factor_setup`: no second factor is set up yet. */
export type AccessRefusalReason = "two_factor" | "two_factor_setup";

export interface AccessRefusal {
    organizationId: string;
    organizationName: string;
    reason: AccessRefusalReason;
}

/** `error.code` of every refusal below, on every way in. Never `UNAUTHORIZED`: the clients read that as signed out. */
export const ORGANIZATION_ACCESS_REFUSED = "ORGANIZATION_ACCESS_REFUSED";

const REFUSAL_MESSAGES: Record<AccessRefusalReason, (organization: string) => string> = {
    two_factor: (organization) => `${organization} requires two-factor sign-in. Confirm it with a code to continue.`,
    two_factor_setup: (organization) => `${organization} requires two-factor sign-in. Set it up on your account to continue.`,
};

export const accessRefusalMessage = (refusal: AccessRefusal): string => REFUSAL_MESSAGES[refusal.reason](refusal.organizationName);

const isStrong = (signIn: SignIn, twoFactorEnabled: boolean): boolean => {
    if (signIn.kind === "credential") {
        return twoFactorEnabled || signIn.hasPasskey || signIn.hasInstallationSso;
    }

    if (signIn.signInMethod === INSTALLATION_SSO_METHOD || signIn.secondFactorKind === "passkey") {
        return true;
    }

    // A code confirmed before the person turned two-factor off proves nothing any more.
    return signIn.secondFactorKind === "totp" && twoFactorEnabled;
};

/** Why this sign-in may not use the account, one entry per organization that refuses it; empty when none does. */
export const judgeSignIn = (rules: ReadonlyArray<OrganizationRules>, signIn: SignIn, account: { twoFactorEnabled: boolean }): AccessRefusal[] => {
    // An administrator of the installation acting as the person: their own access, not a sign-in of the member's.
    if (signIn.kind === "session" && signIn.impersonated) {
        return [];
    }

    const refusals: AccessRefusal[] = [];

    for (const { organizationId, organizationName, signInRule } of rules) {
        if (signInRule !== undefined && !isStrong(signIn, account.twoFactorEnabled)) {
            refusals.push({ organizationId, organizationName, reason: account.twoFactorEnabled ? "two_factor" : "two_factor_setup" });
        }
    }

    return refusals;
};

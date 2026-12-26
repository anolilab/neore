/**
 * What an organization asks of its members' sign-ins, and how one sign-in is judged against it. Pure: the rows come from
 * `access-reader.ts` (the Worker, over D1) or `access-rows.ts` (a procedure, over `ctx.db`), so every way in gets one answer.
 *
 * The rules hold for the whole account, not only while the organization is the active one: a member's own chats of the
 * organization live among their other chats, so a sign-in that may read the account may read them.
 */

/** `strong`: a second factor, or single sign-on. `sso`: the organization's own single sign-on, for the addresses it covers. */
export const SIGN_IN_RULES = ["strong", "sso"] as const;

export type SignInRule = (typeof SIGN_IN_RULES)[number];

/** The rules of one organization the person belongs to. */
export interface OrganizationRules {
    /** The person owns the organization: what lets them in with a second factor when its identity provider is out of order. */
    isOwner?: boolean;
    organizationId: string;
    organizationName: string;
    signInRule?: SignInRule;
    /** The organization's working identity provider, and the domains it signs in. Unset: it has none, and `sso` asks for `strong` instead. */
    sso?: { domains: ReadonlyArray<string>; providerId: string };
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
    /** The organization whose own identity provider made it. */
    ssoOrganizationId?: string;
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
    /** The organizations' identity providers the account is linked to. */
    ssoProviderIds?: ReadonlyArray<string>;
}

export type SignIn = CredentialSignIn | SessionSignIn;

/** `closed`: the organization's directory closed the account, and nothing the person does opens it. `sso`: sign in through the organization's identity provider. `two_factor`: enter a code. `two_factor_setup`: no second factor is set up yet. */
export type AccessRefusalReason = "closed" | "sso" | "two_factor" | "two_factor_setup";

export interface AccessRefusal {
    /** For `sso`: a second factor does as well, because the person owns the organization and its provider may be down. */
    acceptsSecondFactor?: true;
    organizationId: string;
    organizationName: string;
    /** The identity provider to sign in with, for `sso`. */
    providerId?: string;
    reason: AccessRefusalReason;
}

/** `error.code` of every refusal below, on every way in. Never `UNAUTHORIZED`: the clients read that as signed out. */
export const ORGANIZATION_ACCESS_REFUSED = "ORGANIZATION_ACCESS_REFUSED";

const REFUSAL_MESSAGES: Record<AccessRefusalReason, (organization: string) => string> = {
    closed: (organization) => `${organization} has closed this account. Ask its administrator.`,
    sso: (organization) => `${organization} requires its own single sign-on. Sign in with it to continue.`,
    two_factor: (organization) => `${organization} requires two-factor sign-in. Confirm it with a code to continue.`,
    two_factor_setup: (organization) => `${organization} requires two-factor sign-in. Set it up on your account to continue.`,
};

export const accessRefusalMessage = (refusal: AccessRefusal): string => REFUSAL_MESSAGES[refusal.reason](refusal.organizationName);

export interface JudgedAccount {
    /** The organization whose directory closed the account (`scim/store.ts`). */
    closedBy?: { organizationId: string; organizationName: string };
    /** The domain of the person's address, in canonical form. */
    emailDomain?: string;
    /** An administrator of the installation, whose account no organization's provider opens (`auth/organization-sso.ts`). */
    isInstallationAdmin?: boolean;
    twoFactorEnabled: boolean;
}

const hasSecondFactor = (signIn: SignIn, account: JudgedAccount): boolean => {
    if (signIn.kind === "credential") {
        return account.twoFactorEnabled || signIn.hasPasskey;
    }

    // A code confirmed before the person turned two-factor off proves nothing any more.
    return signIn.secondFactorKind === "passkey" || (signIn.secondFactorKind === "totp" && account.twoFactorEnabled);
};

/** Whether the organization has a working provider, and it signs this address in. */
const isCovered = ({ sso }: OrganizationRules, { emailDomain, isInstallationAdmin }: JudgedAccount): boolean =>
    sso !== undefined && isInstallationAdmin !== true && emailDomain !== undefined && sso.domains.includes(emailDomain);

/**
 * Made by, or for a credential linked to, this organization's own identity provider. Another organization's says nothing here, nor does a
 * sign-in through one that was removed since, or that lost the domain of the address.
 */
const isThroughSsoOf = (signIn: SignIn, rules: OrganizationRules, account: JudgedAccount): boolean =>
    isCovered(rules, account) &&
    (signIn.kind === "session"
        ? signIn.ssoOrganizationId === rules.organizationId
        : rules.sso !== undefined && (signIn.ssoProviderIds ?? []).includes(rules.sso.providerId));

const isInstallationSso = (signIn: SignIn): boolean =>
    signIn.kind === "session" ? signIn.signInMethod === INSTALLATION_SSO_METHOD : signIn.hasInstallationSso;

/** What one organization's rule still asks of the sign-in, or `null`. */
const judgeRule = (rules: OrganizationRules, signIn: SignIn, account: JudgedAccount): Omit<AccessRefusal, "organizationId" | "organizationName"> | null => {
    const { signInRule, sso } = rules;

    if (signInRule === undefined || isThroughSsoOf(signIn, rules, account)) {
        return null;
    }

    // A member with an address the provider does not cover (a contractor) could never pass it: they are held to a second factor.
    if (signInRule === "sso" && sso !== undefined && isCovered(rules, account)) {
        if (rules.isOwner !== true) {
            return { providerId: sso.providerId, reason: "sso" };
        }

        return hasSecondFactor(signIn, account) ? null : { acceptsSecondFactor: true, providerId: sso.providerId, reason: "sso" };
    }

    if (hasSecondFactor(signIn, account) || isInstallationSso(signIn)) {
        return null;
    }

    return { reason: account.twoFactorEnabled ? "two_factor" : "two_factor_setup" };
};

/** Why this sign-in may not use the account, one entry per organization that refuses it; empty when none does. */
export const judgeSignIn = (rules: ReadonlyArray<OrganizationRules>, signIn: SignIn, account: JudgedAccount): AccessRefusal[] => {
    // An administrator of the installation acting as the person: their own access, not a sign-in of the member's.
    if (signIn.kind === "session" && signIn.impersonated) {
        return [];
    }

    if (account.closedBy) {
        return [{ ...account.closedBy, reason: "closed" }];
    }

    return rules.flatMap((organization) => {
        const refusal = judgeRule(organization, signIn, account);

        return refusal === null ? [] : [{ organizationId: organization.organizationId, organizationName: organization.organizationName, ...refusal }];
    });
};

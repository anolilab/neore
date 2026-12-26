import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";

import type { useAuth } from "./auth-ui-provider";
import { SSO_PATH } from "./auth-view-paths";
import { outboundDestination } from "./sign-in-redirect";

type AuthClient = ReturnType<typeof useAuth>["authClient"];

/**
 * Starts an organization's single sign-on: by a work address, or by the provider the backend named to a refused member. The answer carries
 * the provider's page, and better-auth's client goes there.
 */
export const startSso = async (
    authClient: AuthClient,
    by: { email: string } | { providerId: string },
    { callbackURL, redirectTo }: { callbackURL: string; redirectTo: string },
): Promise<void> => {
    // A refusal comes back to the page above, and a second try from there still goes where the first one was going.
    const errorCallbackURL = `${SSO_PATH}?redirectTo=${encodeURIComponent(outboundDestination(redirectTo))}`;

    await authClient.$fetch("/sign-in/sso", { body: { ...by, callbackURL, errorCallbackURL }, method: "POST", throw: true });
};

const REASONS: Record<string, MessageDescriptor> = {
    access_denied: msg`Your identity provider did not let you in. Ask your administrator for access to Neore.`,
    "account not linked": msg`This sign-in could not be connected to your Neore account. Its address has to be verified and belong to one of your organization's domains.`,
    ACCOUNT_BEING_DELETED: msg`This account is being deleted.`,
    BANNED_USER: msg`This account is suspended.`,
    SIGN_UP_INVITE_REQUIRED: msg`You have no Neore account yet, and creating one needs an invitation. Ask one of your organization's owners.`,
    SSO_ACCEPT_INVITATION: msg`Accept your organization's invitation first: open the link in its email and sign in another way.`,
    SSO_ADMIN_ACCOUNT: msg`An administrator's account cannot be opened through a company's single sign-on. Sign in another way.`,
    SSO_EMAIL_OUTSIDE_DOMAIN: msg`Your identity provider sent an address outside your organization's domains.`,
    SSO_EMAIL_UNVERIFIED: msg`Your identity provider has not verified your email address. Ask your administrator.`,
    SSO_JOIN_FIRST: msg`You have a Neore account already. Sign in another way and join your company in Settings, under Organizations. After that you can sign in here.`,
    SSO_NOT_A_MEMBER: msg`You are not in this organization. Ask one of its owners to invite you.`,
    SSO_NOT_AVAILABLE: msg`There is no single sign-on for this address.`,
    // The organization's business, not the person's: it says nothing of the plan.
    TEAM_PLAN_REQUIRED: msg`Your company sign-in worked, but this organization cannot add new people at the moment. Ask an owner of the organization.`,
    SSO_OTHER_BROWSER: msg`This sign-in was started in another browser, or too long ago. Start it again here.`,
};

/** Why a sign-in through an organization's provider failed, from the code in the address. The provider's own text is never shown: anybody can write it into a link. */
export const ssoRefusal = (code: string): MessageDescriptor =>
    Object.hasOwn(REASONS, code) ? REASONS[code]! : msg`Signing in did not work. Try again, or ask your administrator to check the connection.`;

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/** For an error with nothing better to say, and for one whose own words must not be shown. */
export const GENERAL_ERROR = msg`Something went wrong. Try again.`;

/** The auth server's rate limit answers with a status and no code. */
export const TOO_MANY_REQUESTS = msg`Too many requests. Please try again in a moment.`;

const CODE_EXPIRED = msg`This code has expired. Request a new one.`;
const EMAIL_DID_NOT_WORK = msg`That did not work with this email address. If you already have an account, sign in or reset your password.`;
const INVITATION_ENDED = msg`This invitation is no longer valid.`;
const LIMIT_REACHED = msg`Your organization has reached its limit for this.`;
const LINK_ENDED = msg`This link is invalid or has expired. Request a new one.`;
const NEEDS_OWNER = msg`An organization needs an owner. Make another member an owner first.`;
const NOT_ALLOWED = msg`You are not allowed to do this.`;
const NOT_THERE = msg`This is no longer there. Reload the page.`;
const PASSKEY_CANCELLED = msg`The passkey request was cancelled.`;
const PASSKEY_FAILED = msg`The passkey did not work. Try again.`;
const SECURITY_CHECK_FAILED = msg`The security check did not go through. Try again.`;
const SESSION_ENDED = msg`Your session has expired. Reload the page and sign in again.`;
const SIGN_IN_AGAIN_FIRST = msg`Sign out and in again first, then make this change right away.`;
const SLUG_TAKEN = msg`This slug is already taken`;
const TOO_MANY_ATTEMPTS = msg`Too many attempts. Request a new code.`;
const TWO_FACTOR_OFF = msg`Two-factor authentication is not turned on for this account.`;
const USER_BANNED = msg`You have been banned from this application`;
const VERIFY_BEFORE_INVITATION = msg`Verify your email address before you answer the invitation.`;
const WRONG_CODE = msg`Invalid verification code`;
const WRONG_EMAIL_OR_PASSWORD = msg`Invalid email or password`;

/**
 * Words for the codes a person of this app can meet: those of the auth plugins in use and of the backend. A code that is not
 * here is shown with the server's own message (`getLocalizedError`).
 *
 * A code that tells whether an address has an account gets words that do not.
 */
const MESSAGES: Partial<Record<string, MessageDescriptor>> = {
    ACCOUNT_BEING_DELETED: msg`This account is being deleted.`,
    ACCOUNT_NOT_FOUND: GENERAL_ERROR,
    ACCOUNT_TEMPORARILY_LOCKED: msg`Too many wrong codes. Try again in 15 minutes.`,
    AUTH_CANCELLED: PASSKEY_CANCELLED,
    AUTHENTICATION_FAILED: PASSKEY_FAILED,
    BACKUP_CODES_NOT_ENABLED: TWO_FACTOR_OFF,
    BANNED_USER: USER_BANNED,
    CHALLENGE_NOT_FOUND: PASSKEY_FAILED,
    CREDENTIAL_ACCOUNT_NOT_FOUND: GENERAL_ERROR,
    EMAIL_MISMATCH: GENERAL_ERROR,
    EMAIL_NOT_FOUND: GENERAL_ERROR,
    EMAIL_NOT_VERIFIED: msg`Verify your email address first: we have sent you a new verification link.`,
    EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION: VERIFY_BEFORE_INVITATION,
    EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION: VERIFY_BEFORE_INVITATION,
    FAILED_TO_GET_SESSION: SESSION_ENDED,
    FAILED_TO_UNLINK_LAST_ACCOUNT: msg`You cannot remove your only way to sign in.`,
    FAILED_TO_UPDATE_PASSKEY: PASSKEY_FAILED,
    FAILED_TO_VERIFY_REGISTRATION: PASSKEY_FAILED,
    FRESH_SIGN_IN_REQUIRED: SIGN_IN_AGAIN_FIRST,
    INTERNAL_SERVER_ERROR: GENERAL_ERROR,
    INVALID_BACKUP_CODE: msg`Backup code is invalid`,
    INVALID_CODE: WRONG_CODE,
    INVALID_EMAIL: msg`Invalid email address`,
    INVALID_EMAIL_OR_PASSWORD: WRONG_EMAIL_OR_PASSWORD,
    INVALID_OTP: WRONG_CODE,
    INVALID_PASSWORD: msg`Invalid password`,
    INVALID_TOKEN: LINK_ENDED,
    INVALID_TWO_FACTOR_COOKIE: msg`Your sign-in took too long. Start again.`,
    INVALID_USER: GENERAL_ERROR,
    INVITATION_LIMIT_REACHED: LIMIT_REACHED,
    INVITATION_NOT_FOUND: INVITATION_ENDED,
    INVITER_IS_NO_LONGER_A_MEMBER_OF_THE_ORGANIZATION: INVITATION_ENDED,
    KEY_NOT_FOUND: NOT_THERE,
    MEMBER_NOT_FOUND: NOT_THERE,
    MISSING_RESPONSE: SECURITY_CHECK_FAILED,
    MISSING_SECRET_KEY: GENERAL_ERROR,
    NO_ACTIVE_ORGANIZATION: msg`Choose an organization first.`,
    OAUTH_EMAIL_UNVERIFIED: msg`Your sign-in provider did not confirm this email address, so it cannot redeem an invitation.`,
    ORGANIZATION_ACCESS_REFUSED: msg`Your organization asks for more before you can continue. Reload the page to see what.`,
    ORGANIZATION_ALREADY_EXISTS: SLUG_TAKEN,
    ORGANIZATION_MEMBERSHIP_LIMIT_REACHED: LIMIT_REACHED,
    ORGANIZATION_NOT_FOUND: NOT_THERE,
    ORGANIZATION_SLUG_ALREADY_TAKEN: SLUG_TAKEN,
    OTP_EXPIRED: CODE_EXPIRED,
    OTP_HAS_EXPIRED: CODE_EXPIRED,
    OWNER_NEEDS_SECOND_FACTOR: msg`Your organization allows access only from its own addresses. As its owner you need two-factor or a passkey to get in from elsewhere. Add another one first.`,
    PASSKEY_NOT_FOUND: PASSKEY_FAILED,
    PASSKEY_REQUIRES_ACCOUNT: msg`Create an account before adding a passkey.`,
    PASSWORD_TOO_LONG: msg`Password is too long`,
    PASSWORD_TOO_SHORT: msg`Password is too short`,
    PREVIOUSLY_REGISTERED: msg`This passkey is already registered.`,
    RATE_LIMIT_EXCEEDED: TOO_MANY_REQUESTS,
    RECENT_SIGN_IN_REQUIRED: msg`Sign out and in again first, then set up two-factor right away.`,
    REGISTRATION_CANCELLED: PASSKEY_CANCELLED,
    ROLE_NOT_FOUND: NOT_THERE,
    SECOND_FACTOR_REQUIRED: msg`Confirm a two-factor code first.`,
    SESSION_EXPIRED: SIGN_IN_AGAIN_FIRST,
    SESSION_NOT_FRESH: SIGN_IN_AGAIN_FIRST,
    SESSION_REQUIRED: SESSION_ENDED,
    SIGN_UP_INVITE_INVALID: msg`This invitation link is invalid or has expired`,
    SIGN_UP_INVITE_REQUIRED: msg`Sign-up needs an invitation`,
    SOCIAL_ACCOUNT_ALREADY_LINKED: msg`This sign-in is already linked.`,
    SSO_ISSUER_INCOMPLETE: msg`This provider's OpenID configuration lacks something Neore needs.`,
    SSO_ISSUER_MISMATCH: msg`The provider names another issuer. Copy the issuer address exactly as your provider shows it.`,
    SSO_ISSUER_NOT_FOUND: msg`There is no OpenID configuration at this issuer address.`,
    SSO_ISSUER_TIMEOUT: msg`The provider did not answer in time. Try again.`,
    SSO_ISSUER_UNUSABLE: msg`Neore cannot use this issuer address. It has to be a public https address.`,
    SSO_METADATA_INVALID: msg`Neore cannot use this metadata document. It has to name a signing certificate and an https sign-in address.`,
    SSO_NEEDS_A_DOMAIN: msg`Verify a domain of your organization first.`,
    SSO_NOT_AVAILABLE: msg`There is no single sign-on here.`,
    TEAM_MEMBER_LIMIT_REACHED: LIMIT_REACHED,
    TEAM_NOT_FOUND: NOT_THERE,
    TEAM_PLAN_REQUIRED: msg`This needs an organization on the Team plan.`,
    TOKEN_EXPIRED: LINK_ENDED,
    TOO_MANY_ATTEMPTS,
    TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: TOO_MANY_ATTEMPTS,
    TOTP_NOT_ENABLED: TWO_FACTOR_OFF,
    TWO_FACTOR_NOT_ENABLED: TWO_FACTOR_OFF,
    TWO_FACTOR_REQUIRED_BY_ORGANIZATION: msg`Your organization requires two-factor sign-in, so it cannot be turned off.`,
    UNABLE_TO_CREATE_SESSION: PASSKEY_FAILED,
    UNAUTHORIZED_SESSION: SESSION_ENDED,
    UNKNOWN_ERROR: GENERAL_ERROR,
    USER_ALREADY_EXISTS: EMAIL_DID_NOT_WORK,
    USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: EMAIL_DID_NOT_WORK,
    USER_BANNED,
    USER_EMAIL_NOT_FOUND: GENERAL_ERROR,
    USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION: msg`This person is already a member of the organization.`,
    USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION: msg`This person is already invited to the organization.`,
    USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION: NOT_THERE,
    USER_NOT_FOUND: GENERAL_ERROR,
    VERIFICATION_FAILED: SECURITY_CHECK_FAILED,
    YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION: msg`This invitation is for another email address.`,
    YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER: NEEDS_OWNER,
    YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER: NEEDS_OWNER,
    YOU_HAVE_REACHED_THE_MAXIMUM_NUMBER_OF_ORGANIZATIONS: msg`You have reached the maximum number of organizations`,
    YOU_HAVE_REACHED_THE_MAXIMUM_NUMBER_OF_TEAMS: LIMIT_REACHED,
};

/** The words for an error code, or `undefined` when nobody wrote any. */
export const errorMessageOf = (code: string): MessageDescriptor | undefined =>
    (Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined) ?? (code.startsWith("YOU_ARE_NOT_ALLOWED_TO_") ? NOT_ALLOWED : undefined);

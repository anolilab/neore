/**
 * The names a private value goes by in the web app's code and in what the backend answers. Shared by the rule that asks for a cover
 * (`private-value-in-markup`) and by the test that opens every page story and looks for the values (`apps/web/src/storybook/hiding-leaks/`),
 * so a new kind of private value is named once.
 */

/** Names that always hold one: an email address, a key, a code, a link that opens something, an address of a computer. */
export const PRIVATE_NAMES = new Set([
    "adminEmail",
    "backupCodes",
    "billingEmail",
    "email",
    "guestLink",
    "hostname",
    "inviteEmail",
    "invitedEmail",
    "inviteLink",
    "ipAddress",
    "publicAccessToken",
    "publicLink",
    "targetUserEmail",
    "totpURI",
    "userCode",
    "webhookSecret",
    "webhookUrl",
]);

/** Names of an account on a git host: a handle on most, an email address on Azure DevOps. The rule asks for `shownLogin(…)`; the test goes by the value. */
export const LOGIN_NAMES = new Set(["assignees", "authorLogin", "reviewers"]);

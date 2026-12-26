import { v } from "lunorash/server";

import { internal } from "../../_generated/internal";
import { internalAction } from "../../_generated/server";
import { DEFAULT_EMAIL_LOCALE, emailLocaleOf } from "../../email/locale";
import { queueEmail } from "../../email/mailer";
import { MAX_LENGTH } from "../../lib/validators";

/**
 * The language is the one stored when the person asked (`gdprRequests.userLanguage`, and the workflow's own copy of it): by the time
 * this runs their settings are erased. A request without one is mailed in English.
 */
export const sendDeletionConfirmedEmailAction = internalAction
    .input({ requestId: v.optional(v.id("gdprRequests")), userEmail: v.string(), userLanguage: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.null())
    .action(async ({ args: { requestId, userEmail, userLanguage }, ctx }) => {
        const { default: AccountDeletionConfirmedEmail, subject } = await import("../../email/templates/account-deletion-confirmed");
        const request = requestId === undefined ? null : await ctx.runQuery(internal.gdpr.functions.getRequestById, { requestId });
        const locale = emailLocaleOf(userLanguage) ?? emailLocaleOf(request?.userLanguage) ?? DEFAULT_EMAIL_LOCALE;

        await queueEmail({ react: AccountDeletionConfirmedEmail({ locale }), subject: subject(locale), to: userEmail });

        // Declared `.output(v.null())`; return it rather than falling off the
        // end, which yields `undefined` and does not match the contract.
        return null;
    });

export default sendDeletionConfirmedEmailAction;

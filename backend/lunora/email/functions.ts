import { consumeQueuedSend } from "@lunora/mail";
import { v } from "lunorash/server";
import { createElement } from "react";

import { internal } from "../_generated/internal";
import { internalAction } from "../_generated/server";
import { SITE_URL } from "../env";
import { INVITATION_EXPIRATION_SECONDS } from "../lib/constants";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { MAX_LENGTH } from "../lib/validators";
import type { EmailLocale } from "./locale";
import { DEFAULT_EMAIL_LOCALE, emailLocaleOf } from "./locale";
import { mailer, queueEmail } from "./mailer";
import { storedLanguageOf } from "./stored-language";
import type { ContractDeclaration } from "./templates/contract-declaration";

const emailLogger = logger.scope("email");

/**
 * The queue half of `mailer().queue()` (`./mailer.ts`): sends one rendered
 * message. `consumeQueuedSend` re-checks the body's shape, which is why it is
 * `v.any()` here. A throw fails the job, so the jobs queue retries it and then
 * dead-letters it.
 */
export const deliverEmail = internalAction
    .input({ message: v.any() })
    .output(v.null())
    .action(async ({ args: { message } }) => {
        await consumeQueuedSend(mailer(), message);

        return null;
    });

/**
 * Every sender below takes the `locale` the mail is written in. Where it comes from is the caller's rule (`./AGENTS.md`): the
 * language of the request for a mail that answers one, the stored `userSettings.appLanguage` for one that does not.
 */
export const sendEmailVerification = async ({ locale, to, url }: { locale: EmailLocale; to: string; url: string }) => {
    const { default: VerifyEmail, subject } = await import("./templates/verify-email");

    await queueEmail({ react: createElement(VerifyEmail, { locale, url }), subject: subject(locale), to });
};

export const sendOTPVerification = async ({ code, locale, to }: { code: string; locale: EmailLocale; to: string }) => {
    const { default: VerifyOTP, subject } = await import("./templates/verify-otp");

    await queueEmail({ react: createElement(VerifyOTP, { code, locale }), subject: subject(locale), to });
};

export const sendMagicLink = async ({ locale, to, url }: { locale: EmailLocale; to: string; url: string }) => {
    const { default: MagicLinkEmail, subject } = await import("./templates/magic-link");

    await queueEmail({ react: createElement(MagicLinkEmail, { locale, url }), subject: subject(locale), to });
};

export const sendResetPassword = async ({ locale, to, url }: { locale: EmailLocale; to: string; url: string }) => {
    const { default: ResetPasswordEmail, subject } = await import("./templates/reset-password");

    await queueEmail({ react: createElement(ResetPasswordEmail, { locale, url }), subject: subject(locale), to });
};

/** Tells an account's address that two-factor sign-in was turned on or off, in case someone else did it. */
export const sendTwoFactorChanged = async ({ enabled, locale, to }: { enabled: boolean; locale: EmailLocale; to: string }) => {
    const { default: TwoFactorChangedEmail, subject } = await import("./templates/two-factor-changed");

    await queueEmail({ react: createElement(TwoFactorChangedEmail, { enabled, locale }), subject: subject(locale, enabled), to });
};

export const sendDomainProofMissing = async ({
    domain,
    isLapsed,
    lapsesAt,
    locale,
    to,
}: {
    domain: string;
    isLapsed: boolean;
    lapsesAt: number;
    locale: EmailLocale;
    to: string;
}) => {
    const { default: DomainProofMissingEmail, subject } = await import("./templates/domain-proof-missing");

    await queueEmail({
        react: createElement(DomainProofMissingEmail, { domain, isLapsed, lapsesAt, locale }),
        subject: subject(locale, { domain, isLapsed }),
        to,
    });
};

/** Renders and queues the invitation, in `locale`. The job below chooses it; this is what it and the tests share. */
export const sendOrganizationInviteIn = async ({
    invitationId,
    inviterEmail,
    inviterName,
    locale,
    organizationName,
    role,
    to,
}: {
    invitationId: string;
    inviterEmail: string;
    inviterName: string;
    locale: EmailLocale;
    organizationName: string;
    role: string;
    to: string;
}) => {
    const { default: OrganizationInviteEmail, subject } = await import("./templates/organization-invite");

    await queueEmail({
        react: createElement(OrganizationInviteEmail, {
            // Without a language in the address: opening one would switch the reader's app to it, and it may only be the inviter's.
            acceptUrl: new URL(`/auth/accept-invitation/${invitationId}`, SITE_URL).href,
            expiresInDays: INVITATION_EXPIRATION_SECONDS / (24 * 60 * 60),
            inviterEmail,
            inviterName,
            locale,
            organizationName,
            role,
            to,
        }),
        subject: subject(locale, { inviterName, organizationName }),
        to,
    });
};

/**
 * The language of an invitation: the invited person's own when they have an account, else the inviter's, else the language the
 * inviter's request was made in, else English. Whether an account exists is the one thing the inviter must not learn from the
 * answer to their request, so this is chosen here, in a job, and the request does the same work whichever way it turns out.
 */
export const chooseInvitationLocale = ({
    inviteeStored,
    inviterStored,
    requestLocale,
}: {
    inviteeStored: EmailLocale | null;
    inviterStored: EmailLocale | null;
    requestLocale: EmailLocale | null;
}): EmailLocale => inviteeStored ?? inviterStored ?? requestLocale ?? DEFAULT_EMAIL_LOCALE;

export const deliverOrganizationInvite = internalAction
    .input({
        invitationId: v.string().max(MAX_LENGTH.id),
        inviterEmail: v.string().max(MAX_LENGTH.short),
        inviterId: v.string().max(MAX_LENGTH.id),
        inviterName: v.string().max(MAX_LENGTH.long),
        organizationName: v.string().max(MAX_LENGTH.long),
        requestLocale: v.optional(v.string().max(MAX_LENGTH.short)),
        role: v.string().max(MAX_LENGTH.long),
        to: v.string().max(MAX_LENGTH.short),
    })
    .output(v.null())
    .action(async ({ args: { requestLocale, ...invitation }, ctx }) => {
        let inviteeId: string | null = null;

        try {
            inviteeId = await ctx.runQuery(internal.email.language.userIdOfEmail, { email: invitation.to });
        } catch (error) {
            emailLogger.warn("Whether an invited address has an account could not be read; the inviter's language is used", { error });
        }

        const locale = chooseInvitationLocale({
            inviteeStored: inviteeId === null ? null : await storedLanguageOf(inviteeId),
            inviterStored: await storedLanguageOf(invitation.inviterId),
            requestLocale: emailLocaleOf(requestLocale) ?? null,
        });

        await sendOrganizationInviteIn({ ...invitation, locale });

        return null;
    });

/**
 * Hands the invitation to the jobs queue, and nothing else: whether the invited address has an account, and in which language, is
 * read there (see {@link chooseInvitationLocale}).
 */
export const sendOrganizationInvite = async ({
    invitationId,
    inviterEmail,
    inviterId,
    inviterName,
    organizationName,
    requestLocale,
    role,
    to,
}: {
    invitationId: string;
    inviterEmail: string;
    inviterId: string;
    inviterName: string;
    organizationName: string;
    /** The language of the inviter's own request, as a last resort. */
    requestLocale: EmailLocale | undefined;
    role: string;
    to: string;
}) => {
    await enqueueJob(
        internal.email.functions.deliverOrganizationInvite,
        { invitationId, inviterEmail, inviterId, inviterName, organizationName, ...(requestLocale && { requestLocale }), role, to },
        { shardKey: ROOT_SHARD_KEY },
    );
};

/** Tells an owner that their organization's Team plan has ended, what is paused and what keeps working. An account notice: no opt-out, like the other account mails. */
export const sendTeamEnded = async ({
    locale,
    members,
    organizationName,
    teamUrl,
    to,
}: {
    locale: EmailLocale;
    members: number;
    organizationName: string;
    teamUrl: string;
    to: string;
}) => {
    const { default: TeamEndedEmail, subject } = await import("./templates/team-ended");

    await queueEmail({ react: createElement(TeamEndedEmail, { locale, members, organizationName, teamUrl }), subject: subject(locale, organizationName), to });
};

/** A cancellation or withdrawal as it arrived: to the person who sent it, and with `operatorNote` to an administrator. */
export const sendContractDeclaration = async ({
    declaration,
    locale,
    operatorNote,
    to,
}: {
    declaration: ContractDeclaration;
    locale: EmailLocale;
    operatorNote?: string;
    to: string;
}) => {
    const { default: ContractDeclarationEmail, subject } = await import("./templates/contract-declaration");

    await queueEmail({
        react: createElement(ContractDeclarationEmail, { declaration, locale, operatorNote }),
        subject: subject(locale, declaration),
        to,
    });
};

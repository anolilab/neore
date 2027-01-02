/**
 * Every template with the props its tests render it with: the one list `email-render.test.ts` (fixtures) and `email-languages.test.ts`
 * (all nine languages) walk. A new template goes in here, and its fixtures are captured by `UPDATE_EMAIL_FIXTURES=1`.
 */
import type { ComponentType } from "react";

import type { EmailLocale } from "../locale";
import AccountDeletionConfirmed, { copy as accountDeletionCopy, subject as accountDeletionSubject } from "./account-deletion-confirmed";
import type { Dictionary } from "./components/copy";
import ContractDeclaration, { copy as declarationCopy, subject as declarationSubject } from "./contract-declaration";
import DataExportReady, { copy as dataExportCopy, subject as dataExportSubject } from "./data-export-ready";
import DomainProofMissing, { copy as domainProofCopy, subject as domainProofSubject } from "./domain-proof-missing";
import MagicLink, { copy as magicLinkCopy, subject as magicLinkSubject } from "./magic-link";
import OrganizationInvite, { copy as inviteCopy, subject as inviteSubject } from "./organization-invite";
import ResetPassword, { copy as resetCopy, subject as resetSubject } from "./reset-password";
import TaskOutcome, { copy as taskCopy, subject as taskSubject } from "./task-outcome";
import TeamEnded, { copy as teamEndedCopy, subject as teamEndedSubject } from "./team-ended";
import TwoFactorChanged, { copy as twoFactorCopy, subject as twoFactorSubject } from "./two-factor-changed";
import VerifyEmail, { copy as verifyEmailCopy, subject as verifyEmailSubject } from "./verify-email";
import VerifyOTP, { copy as verifyOtpCopy, subject as verifyOtpSubject } from "./verify-otp";

const NEW_YEAR = Date.UTC(2026, 11, 31);

export interface EmailCase {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each template has its own prop shape
    Component: ComponentType<any>;
    /** The dictionary of the template, as exported by it. */
    copy: Dictionary<unknown>;
    name: string;
    /** The language of the second fixture. Every language but English is somebody's. */
    other: Exclude<EmailLocale, "en">;
    /** The props apart from `locale`. */
    props: Record<string, unknown>;
    /** The subject, as the sender builds it. */
    subject: (locale: EmailLocale) => string;
}

export const CASES: EmailCase[] = [
    { Component: VerifyOTP, copy: verifyOtpCopy, name: "verify-otp", other: "de", props: { code: "123456" }, subject: verifyOtpSubject },
    { Component: MagicLink, copy: magicLinkCopy, name: "magic-link", other: "es", props: { url: "https://ex.test/m" }, subject: magicLinkSubject },
    { Component: VerifyEmail, copy: verifyEmailCopy, name: "verify-email", other: "fr", props: { url: "https://ex.test/v" }, subject: verifyEmailSubject },
    { Component: ResetPassword, copy: resetCopy, name: "reset-password", other: "it", props: { url: "https://ex.test/r" }, subject: resetSubject },
    {
        Component: OrganizationInvite,
        copy: inviteCopy,
        name: "organization-invite",
        other: "ja",
        props: {
            acceptUrl: "https://ex.test/i",
            expiresInDays: 7,
            inviterEmail: "d@ex.test",
            inviterName: "Dana",
            organizationName: "Acme Corp",
            role: "admin",
            to: "u@ex.test",
        },
        subject: (locale) => inviteSubject(locale, { inviterName: "Dana", organizationName: "Acme Corp" }),
    },
    {
        Component: AccountDeletionConfirmed,
        copy: accountDeletionCopy,
        name: "account-deletion-confirmed",
        other: "pl",
        props: {},
        subject: accountDeletionSubject,
    },
    {
        Component: TwoFactorChanged,
        copy: twoFactorCopy,
        name: "two-factor-turned-on",
        other: "pt",
        props: { enabled: true },
        subject: (locale) => twoFactorSubject(locale, true),
    },
    {
        Component: TwoFactorChanged,
        copy: twoFactorCopy,
        name: "two-factor-turned-off",
        other: "zh",
        props: { enabled: false },
        subject: (locale) => twoFactorSubject(locale, false),
    },
    {
        Component: DomainProofMissing,
        copy: domainProofCopy,
        name: "domain-proof-missing",
        other: "de",
        props: { domain: "acme.com", isLapsed: false, lapsesAt: NEW_YEAR },
        subject: (locale) => domainProofSubject(locale, { domain: "acme.com", isLapsed: false }),
    },
    {
        Component: DomainProofMissing,
        copy: domainProofCopy,
        name: "domain-proof-lapsed",
        other: "es",
        props: { domain: "acme.com", isLapsed: true, lapsesAt: NEW_YEAR },
        subject: (locale) => domainProofSubject(locale, { domain: "acme.com", isLapsed: true }),
    },
    {
        Component: TaskOutcome,
        copy: taskCopy,
        name: "task-outcome",
        other: "fr",
        props: { title: "Compare three laptops", url: "https://ex.test/t" },
        subject: (locale) => taskSubject(locale, "Compare three laptops"),
    },
    {
        Component: DataExportReady,
        copy: dataExportCopy,
        name: "data-export-ready",
        other: "ja",
        props: { downloadUrl: "https://ex.test/d", expiresAt: NEW_YEAR },
        subject: dataExportSubject,
    },
    {
        Component: TeamEnded,
        copy: teamEndedCopy,
        name: "team-ended",
        other: "it",
        props: { members: 12, organizationName: "Acme", teamUrl: "https://ex.test/team" },
        subject: (locale) => teamEndedSubject(locale, "Acme"),
    },
    {
        Component: ContractDeclaration,
        copy: declarationCopy,
        name: "contract-cancelled",
        other: "de",
        props: {
            declaration: {
                contract: "Neore Pro",
                createdAt: NEW_YEAR,
                email: "u@ex.test",
                endDate: "2027-01-31",
                kind: "terminate",
                name: "Ada Lovelace",
                reason: "It stopped working",
                reference: "NE-1A2B3C4D",
            },
        },
        subject: (locale) => declarationSubject(locale, { kind: "terminate", reference: "NE-1A2B3C4D" }),
    },
    {
        Component: ContractDeclaration,
        copy: declarationCopy,
        name: "contract-withdrawn",
        other: "fr",
        props: {
            declaration: {
                contract: "Neore Pro",
                createdAt: NEW_YEAR,
                email: "u@ex.test",
                kind: "withdraw",
                name: "Ada Lovelace",
                reference: "NE-1A2B3C4D",
            },
        },
        subject: (locale) => declarationSubject(locale, { kind: "withdraw", reference: "NE-1A2B3C4D" }),
    },
];

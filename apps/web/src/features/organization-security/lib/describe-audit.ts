import type { MessageDescriptor } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import type { AuditGroup, AuditKind } from "@neore/backend/organization-security/audit-kinds";

export type AuditPage = ReturnOf<typeof api.organization_security.audit_log.listAuditEvents>;
export type AuditEntry = AuditPage["page"][number];
export type AuditParty = AuditEntry["actor"];

/** What happened, without naming who or what: those are their own lines, so no language has to agree a sentence around a name. */
const KIND_LABELS: Record<AuditKind, MessageDescriptor> = {
    "account.linked": msg`Way to sign in added`,
    "account.unlinked": msg`Way to sign in removed`,
    "api_key.changed": msg`API key changed`,
    "api_key.created": msg`API key created`,
    "api_key.deleted": msg`API key deleted`,
    "audit_log.exported": msg`Audit log exported`,
    "audit_log.turned_off": msg`Audit log turned off`,
    "audit_log.turned_on": msg`Audit log turned on`,
    "billing.plan_changed": msg`Plan changed`,
    "billing.settings_changed": msg`Billing settings changed`,
    "computer.paired": msg`Computer paired`,
    "computer.removed": msg`Computer removed`,
    "domain.added": msg`Domain added`,
    "domain.lapsed": msg`Domain no longer verified`,
    "domain.removed": msg`Domain removed`,
    "domain.verified": msg`Domain verified`,
    "invitation.canceled": msg`Invitation withdrawn`,
    "invitation.declined": msg`Invitation declined`,
    "invitation.sent": msg`Invitation sent`,
    "member.joined": msg`Member joined`,
    "member.left": msg`Member left`,
    "member.removed": msg`Member removed`,
    "member.role_changed": msg`Member role changed`,
    "organization.updated": msg`Organization details changed`,
    "passkey.added": msg`Passkey added`,
    "passkey.removed": msg`Passkey removed`,
    "password.changed": msg`Password changed`,
    "password.reset": msg`Password was reset`,
    "policy.changed": msg`Organization policy changed`,
    "scim.access_closed": msg`Access closed by the company directory`,
    "scim.access_restored": msg`Access restored by the company directory`,
    "scim.connected": msg`Company directory connected`,
    "scim.disconnected": msg`Company directory disconnected`,
    "scim.token_renewed": msg`Token of the company directory renewed`,
    "security.domain_join_off": msg`Joining by company address turned off`,
    "security.domain_join_on": msg`Joining by company address turned on`,
    "security.ip_ranges_changed": msg`Allowed IP addresses changed`,
    "security.reset_by_support": msg`Security rules reset by support`,
    "security.sign_in_rule_changed": msg`Sign-in rule changed`,
    "security.session_length_changed": msg`Length of sign-ins changed`,
    "session.started": msg`Signed in`,
    "sso.added": msg`Single sign-on connected`,
    "sso.changed": msg`Single sign-on changed`,
    "sso.removed": msg`Single sign-on removed`,
    "support.acted_as_member": msg`Support signed in as a member`,
    "team.created": msg`Team created`,
    "team.deleted": msg`Team deleted`,
    "team.member_added": msg`Member added to a team`,
    "team.member_removed": msg`Member removed from a team`,
    "team.updated": msg`Team changed`,
    "two_factor.codes_renewed": msg`New two-factor backup codes made`,
    "two_factor.turned_off": msg`Two-factor turned off`,
    "two_factor.turned_on": msg`Two-factor turned on`,
};

/** A kind a newer backend writes is shown by its own name rather than hidden. */
export const auditLabel = (kind: string): MessageDescriptor =>
    Object.hasOwn(KIND_LABELS, kind) ? KIND_LABELS[kind as AuditKind] : { id: kind, message: kind };

export const GROUP_LABELS: Record<AuditGroup, MessageDescriptor> = {
    members: msg`Members and teams`,
    settings: msg`Organization settings`,
    signIn: msg`Sign-ins and credentials`,
};

/** The fixed words an event's `from` and `to` are made of. A word not listed is shown as it is stored. */
const WORDS: Record<string, MessageDescriptor> = {
    credential: msg`password`,
    account_deleted: msg`account deleted`,
    admin: msg`admin`,
    "app:desktop": msg`desktop app`,
    "app:extension": msg`browser extension`,
    "app:mobile": msg`phone app`,
    email_link: msg`email link`,
    email_otp: msg`email code`,
    enterprise: msg`Enterprise`,
    free: msg`Free`,
    listed: msg`only listed addresses`,
    magic_link: msg`email link`,
    member: msg`member`,
    none: msg`not set`,
    oidc: msg`single sign-on`,
    saml: msg`SAML`,
    owner: msg`owner`,
    passkey: msg`passkey`,
    password: msg`password`,
    pro: msg`Team`,
    second_factor: msg`second factor`,
    sso: msg`the organization's single sign-on`,
    social: msg`Google, GitHub or Microsoft`,
    strong: msg`two-factor or single sign-on`,
    unknown: msg`unknown`,
};

type Translate = (descriptor: MessageDescriptor) => string;

const SEPARATORS = /[+,]/u;

const words = (value: string, translate: Translate): string =>
    value
        .split(SEPARATORS)
        .map((part) => (Object.hasOwn(WORDS, part) ? translate(WORDS[part]!) : part))
        .join(", ");

// eslint-disable-next-line no-restricted-syntax -- a message with a plural in it, no conversion to a string
const hoursMessage = (count: number): MessageDescriptor => msg`${plural(count, { one: "# hour", other: "# hours" })}`;

const hours = (value: string, translate: Translate): string => (value === "none" ? words(value, translate) : translate(hoursMessage(Number(value))));

/** What changed, as in "member → admin" or "password, second factor"; `undefined` when the event says no more than its kind. */
export const auditDetail = ({ from, kind, to }: Pick<AuditEntry, "from" | "kind" | "to">, translate: Translate): string | undefined => {
    if (to === undefined) {
        return undefined;
    }

    if (kind === "security.session_length_changed") {
        return `${hours(from ?? "none", translate)} → ${hours(to, translate)}`;
    }

    return from === undefined ? words(to, translate) : `${words(from, translate)} → ${words(to, translate)}`;
};

/** `coverEmail` gives an address, or what stands for it while private details are covered. */
export const partyName = (party: AuditParty, translate: Translate, coverEmail: (email: string) => string): string => {
    switch (party.type) {
        case "deleted": {
            return translate(msg`Deleted account`);
        }
        case "person": {
            return party.name ?? (party.email === undefined ? undefined : coverEmail(party.email)) ?? translate(msg`Unknown person`);
        }
        case "support": {
            return translate(msg`Neore support`);
        }
        default: {
            return translate(msg`Neore`);
        }
    }
};

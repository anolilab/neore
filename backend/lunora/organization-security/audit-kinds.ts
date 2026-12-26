/**
 * What an organization's audit log can say. A row holds ids and fixed words only (`audit-record.ts`): a kind here never needs a name,
 * an address, a title, a key or any text a person typed. The web app names each kind (`apps/web/src/features/organization-security`).
 */
export const AUDIT_KINDS = {
    members: [
        "invitation.canceled",
        "invitation.declined",
        "invitation.sent",
        "member.joined",
        "member.left",
        "member.removed",
        "member.role_changed",
        "scim.access_closed",
        "scim.access_restored",
        "team.created",
        "team.deleted",
        "team.member_added",
        "team.member_removed",
        "team.updated",
    ],
    settings: [
        "audit_log.exported",
        "audit_log.turned_off",
        "audit_log.turned_on",
        "billing.plan_changed",
        "billing.settings_changed",
        "domain.added",
        "domain.lapsed",
        "domain.removed",
        "domain.verified",
        "organization.updated",
        "policy.changed",
        "security.reset_by_support",
        "scim.connected",
        "scim.disconnected",
        "scim.token_renewed",
        "security.domain_join_off",
        "security.domain_join_on",
        "security.ip_ranges_changed",
        "security.session_length_changed",
        "security.sign_in_rule_changed",
        "sso.added",
        "sso.changed",
        "sso.removed",
    ],
    signIn: [
        "account.linked",
        "account.unlinked",
        "api_key.changed",
        "api_key.created",
        "api_key.deleted",
        "computer.paired",
        "computer.removed",
        "passkey.added",
        "passkey.removed",
        "password.changed",
        "password.reset",
        "session.started",
        "support.acted_as_member",
        "two_factor.codes_renewed",
        "two_factor.turned_off",
        "two_factor.turned_on",
    ],
} as const;

export type AuditGroup = keyof typeof AUDIT_KINDS;

export type AuditKind = (typeof AUDIT_KINDS)[AuditGroup][number];

export const AUDIT_GROUPS = Object.keys(AUDIT_KINDS) as AuditGroup[];

export const isAuditGroup = (value: string): value is AuditGroup => (AUDIT_GROUPS as ReadonlyArray<string>).includes(value);

/** `actorId` of an event nobody signed in did: the system itself, or support (never which administrator). */
export const AUDIT_SYSTEM_ACTOR = "system";
export const AUDIT_SUPPORT_ACTOR = "support";

/** How long a row is kept. */
export const AUDIT_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

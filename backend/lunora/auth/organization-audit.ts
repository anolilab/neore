/**
 * What better-auth's own routes add to an organization's audit log (`organization-security/audit-record.ts`): its members, invitations
 * and teams, and what a member does to their sign-in. The routes are called by the web app directly and write past `ctx.db`, so this
 * plugin's after-hooks are the one place that sees them all, server-side `auth.api` calls included.
 *
 * Asks D1 first which organizations keep a log, so a person in none costs one read and no job. Nothing here may fail the route.
 */
import type { D1DatabaseLike } from "@lunora/d1";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";

import { internal } from "../_generated/internal";
import { enqueueJob } from "../lib/job-queue";
import { authLogger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import type { AuditKind } from "../organization-security/audit-kinds";
import { AUDIT_SUPPORT_ACTOR } from "../organization-security/audit-kinds";
import { SSO_PROVIDER_PREFIX } from "../organization-security/sso-provider";
import { signInMethodOf } from "./organization-access-guard";

type AuditDatabase = Pick<D1DatabaseLike, "prepare">;

/** An event as a route describes it: of one organization, or (`organizationId` unset) of every organization `accountId` is in. */
export interface RouteAuditEvent {
    accountId: string;
    actorId: string;
    from?: string;
    itemId?: string;
    kind: AuditKind;
    organizationId?: string;
    subjectId?: string;
    to?: string;
    viaSupport?: boolean;
}

export type AuditSink = (event: RouteAuditEvent) => Promise<void>;

const ORGANIZATION_SQL = `SELECT "organizationId" FROM "organizationSecurity" WHERE "organizationId" = ? AND "auditLogSince" IS NOT NULL`;

const ACCOUNT_SQL = `SELECT r."organizationId" FROM "member" m JOIN "organizationSecurity" r ON r."organizationId" = m."organizationId" WHERE m."userId" = ? AND r."auditLogSince" IS NOT NULL`;

/** Organizations one job writes to. */
const ORGANIZATIONS_PER_JOB = 10;

/** The sink of the Worker: which organizations keep a log now, then one job for them all. Never throws. */
export const createAuditSink =
    (database: AuditDatabase): AuditSink =>
    async ({ accountId, organizationId, ...event }) => {
        try {
            const statement =
                organizationId === undefined ? database.prepare(ACCOUNT_SQL).bind(accountId) : database.prepare(ORGANIZATION_SQL).bind(organizationId);
            const { results } = await statement.all<{ organizationId: string }>();

            if (results.length === 0) {
                return;
            }

            const shared = { ...event, at: Date.now(), eventKey: crypto.randomUUID() };

            // A job a few organizations at a time: each costs D1 statements of the job's own budget.
            for (let from = 0; from < results.length; from += ORGANIZATIONS_PER_JOB) {
                const organizationIds = results.slice(from, from + ORGANIZATIONS_PER_JOB).map((row) => row.organizationId);

                await enqueueJob(internal.organization_security.audit_record.writeAuditEvents, { ...shared, organizationIds }, { shardKey: ROOT_SHARD_KEY });
            }
        } catch (error) {
            authLogger.error("[auth] an organization audit event could not be queued", { error, kind: event.kind });
        }
    };

interface RouteCall {
    body: Record<string, unknown>;
    path: string;
    returned: Record<string, unknown>;
    /** The person signed in, when the route has a session. */
    userId?: string;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

/** The member a route answered with: `{ member }`, or the member itself. */
const memberIn = (returned: Record<string, unknown>): Record<string, unknown> => ("member" in returned ? record(returned.member) : returned);

/** The names of the settings an update changed. Names only: the new values are what a person typed. */
const ORGANIZATION_FIELDS = ["logo", "metadata", "name", "slug"] as const;

const changedFields = (data: Record<string, unknown>): string => ORGANIZATION_FIELDS.filter((field) => data[field] !== undefined).join(",");

type Described = Omit<RouteAuditEvent, "accountId" | "actorId" | "viaSupport"> & { accountId?: string };

/** What each route did, read from its answer (so a refused or failed call describes nothing). `undefined` when the answer does not say enough. */
const ROUTES: Readonly<Record<string, (call: RouteCall) => Described | undefined>> = {
    "/api-key/create": ({ returned }) => {
        // Also called by the server for a CLI sign-in, with no session: the key names its owner.
        return { accountId: text(returned.referenceId), itemId: text(returned.id), kind: "api_key.created" };
    },
    "/api-key/delete": ({ body }) => {
        return { itemId: text(body.keyId), kind: "api_key.deleted" };
    },
    "/api-key/update": ({ body }) => {
        return { itemId: text(body.keyId), kind: "api_key.changed" };
    },
    "/change-password": () => {
        return { kind: "password.changed" };
    },
    "/organization/accept-invitation": ({ body, returned }) => {
        const member = memberIn(returned);

        return { itemId: text(body.invitationId), kind: "member.joined", organizationId: text(member.organizationId), to: text(member.role) };
    },
    "/organization/cancel-invitation": ({ returned }) => {
        return { itemId: text(returned.id), kind: "invitation.canceled", organizationId: text(returned.organizationId) };
    },
    "/organization/create-team": ({ returned }) => {
        return { itemId: text(returned.id), kind: "team.created", organizationId: text(returned.organizationId) };
    },
    "/organization/invite-member": ({ returned }) => {
        return { itemId: text(returned.id), kind: "invitation.sent", organizationId: text(returned.organizationId), to: text(returned.role) };
    },
    "/organization/leave": ({ returned }) => {
        return { kind: "member.left", organizationId: text(memberIn(returned).organizationId) };
    },
    "/organization/reject-invitation": ({ returned }) => {
        const invitation = record(returned.invitation);

        return { itemId: text(invitation.id), kind: "invitation.declined", organizationId: text(invitation.organizationId) };
    },
    "/organization/remove-member": ({ returned }) => {
        const member = memberIn(returned);

        return { kind: "member.removed", organizationId: text(member.organizationId), subjectId: text(member.userId) };
    },
    "/organization/update": ({ body, returned }) => {
        return { kind: "organization.updated", organizationId: text(returned.id), to: changedFields(record(body.data)) };
    },
    "/organization/update-member-role": ({ returned }) => {
        const member = memberIn(returned);

        return { kind: "member.role_changed", organizationId: text(member.organizationId), subjectId: text(member.userId), to: text(member.role) };
    },
    "/organization/update-team": ({ returned }) => {
        return { itemId: text(returned.id), kind: "team.updated", organizationId: text(returned.organizationId) };
    },
    "/passkey/delete-passkey": ({ body }) => {
        return { itemId: text(body.id), kind: "passkey.removed" };
    },
    "/passkey/verify-registration": ({ returned }) => {
        return { itemId: text(returned.id), kind: "passkey.added" };
    },
    "/two-factor/generate-backup-codes": () => {
        return { kind: "two_factor.codes_renewed" };
    },
    "/unlink-account": ({ body }) => {
        return { kind: "account.unlinked", to: text(body.providerId) };
    },
};

/** Routes about one organization. One of them whose answer names none is dropped, never spread over the person's others. */
const isOrganizationRoute = (path: string): boolean => path.startsWith("/organization/");

export const describeRoute = (call: RouteCall): Omit<RouteAuditEvent, "viaSupport"> | undefined => {
    const described = ROUTES[call.path]?.(call);
    const accountId = described?.accountId ?? call.userId;

    if (!described || accountId === undefined || (isOrganizationRoute(call.path) && described.organizationId === undefined)) {
        return undefined;
    }

    return { ...described, accountId, actorId: call.userId ?? accountId };
};

/** Routes that do not answer with the organization, or not with what was there before: the row is read ahead of the change. */
const ADD_TEAM_MEMBER_PATH = "/organization/add-team-member";
const REMOVE_TEAM_PATH = "/organization/remove-team";
const REMOVE_TEAM_MEMBER_PATH = "/organization/remove-team-member";
const UPDATE_ROLE_PATH = "/organization/update-member-role";

interface Lookup {
    findOne: (input: { model: string; where: { field: string; value: unknown }[] }) => Promise<unknown>;
}

interface Before {
    organizationId?: string;
    role?: string;
    session?: { impersonatedBy?: string | null; userId: string };
}

/** What was done to a team, by routes that name it only by id. Its organization is the team's own, whatever the request says. */
const TEAM_KINDS: Readonly<Record<string, AuditKind>> = {
    [ADD_TEAM_MEMBER_PATH]: "team.member_added",
    [REMOVE_TEAM_MEMBER_PATH]: "team.member_removed",
    [REMOVE_TEAM_PATH]: "team.deleted",
};

const teamKindOf = (path: string | undefined): AuditKind | undefined => (path !== undefined && Object.hasOwn(TEAM_KINDS, path) ? TEAM_KINDS[path] : undefined);

const readChangedRow = async (adapter: Lookup, path: string | undefined, body: Record<string, unknown>): Promise<Omit<Before, "session">> => {
    const isRole = path === UPDATE_ROLE_PATH;
    const id = text(isRole ? body.memberId : body.teamId);

    if (id === undefined || (!isRole && teamKindOf(path) === undefined)) {
        return {};
    }

    const row = record(await adapter.findOne({ model: isRole ? "member" : "team", where: [{ field: "id", value: id }] }));

    return isRole ? { role: text(row.role) } : { organizationId: text(row.organizationId) };
};

const isAudited = (path: string | undefined): boolean => path !== undefined && (Object.hasOwn(ROUTES, path) || teamKindOf(path) !== undefined);

/** How a session was made, in fixed words: the method, `+second_factor`, and the app a grant is for. */
export const sessionWords = (session: Record<string, unknown>): string =>
    [
        text(session.signInMethod) ?? "unknown",
        ...(session.secondFactorAt ? ["second_factor"] : []),
        ...(text(session.clientGrant) ? [`app:${String(session.clientGrant)}`] : []),
    ].join("+");

/** The desktop app trades its code for a new session here: a sign-in, though no method of its own. */
const DESKTOP_GRANT_PATH = "/client-grant/cookie";

const IMPERSONATE_PATH = "/admin/impersonate-user";

/** Checking a code: a sign-in when no session was open, and a step-up or the setup of two-factor inside one that was. */
const isCodeCheck = (path: string | undefined): boolean => path?.startsWith("/two-factor/verify-") === true;

/** The sign-in a route just made, or `undefined`. A password that still waits for its code made none: better-auth took its session back. */
const describeSignIn = (
    path: string,
    { hadSession, newSession, providerId }: { hadSession: boolean; newSession?: Record<string, unknown>; providerId: unknown },
): RouteAuditEvent | undefined => {
    const userId = text(newSession?.userId);

    if (!newSession || userId === undefined || (hadSession && isCodeCheck(path))) {
        return undefined;
    }

    if (path === IMPERSONATE_PATH) {
        return { accountId: userId, actorId: AUDIT_SUPPORT_ACTOR, kind: "support.acted_as_member", subjectId: userId };
    }

    const isSignIn = path === DESKTOP_GRANT_PATH || signInMethodOf(path, providerId) !== undefined;

    return isSignIn ? { accountId: userId, actorId: userId, kind: "session.started", to: sessionWords(newSession) } : undefined;
};

/** `sink` unset (options built with no database, in tests) records nothing. Installed after `twoFactor()`, whose after-hook takes a half-made sign-in back first. */
export const organizationAudit = (sink?: AuditSink) => {
    /** Who asked, and what the row said, before the route changed it: a route can end its own session or delete the row. */
    const before = new WeakMap<object, Before>();

    return {
        hooks: {
            after: [
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const event =
                            sink &&
                            describeSignIn(ctx.path ?? "", {
                                hadSession: before.get(ctx.context)?.session !== undefined,
                                newSession: ctx.context.newSession?.session as Record<string, unknown> | undefined,
                                providerId: (ctx.params as { id?: unknown } | undefined)?.id,
                            });

                        if (event) {
                            await sink(event);
                        }
                    }),
                    matcher: (ctx) => ctx.path === DESKTOP_GRANT_PATH || ctx.path === IMPERSONATE_PATH || signInMethodOf(ctx.path, undefined) !== undefined,
                },
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const { returned } = ctx.context;

                        if (!sink || ctx.path === undefined || returned instanceof APIError || returned instanceof Error) {
                            return;
                        }

                        const { session, ...known } = before.get(ctx.context) ?? {};
                        const body = record(ctx.body);
                        const call: RouteCall = { body, path: ctx.path, returned: record(returned), ...(session && { userId: session.userId }) };
                        let event = describeRoute(call);

                        const teamKind = teamKindOf(ctx.path);

                        if (teamKind && session && known.organizationId) {
                            event = {
                                accountId: session.userId,
                                actorId: session.userId,
                                itemId: text(body.teamId),
                                kind: teamKind,
                                organizationId: known.organizationId,
                                ...(ctx.path !== REMOVE_TEAM_PATH && { subjectId: text(body.userId) }),
                            };
                        }

                        if (event) {
                            await sink({ ...event, ...(known.role && { from: known.role }), ...(session?.impersonatedBy && { viaSupport: true }) });
                        }
                    }),
                    matcher: (ctx) => isAudited(ctx.path),
                },
            ],
            before: [
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        if (!sink) {
                            return;
                        }

                        try {
                            // A call the server makes itself (a CLI key) has no request, and so no session.
                            const current = ctx.request || ctx.headers ? await getSessionFromCtx(ctx) : null;
                            const session = current?.session as Before["session"];

                            before.set(ctx.context, {
                                ...(session && { session }),
                                ...(await readChangedRow(ctx.context.adapter as unknown as Lookup, ctx.path, record(ctx.body))),
                            });
                        } catch (error) {
                            // The route goes on without its entry: a log that cannot be written must not stop an owner from removing someone.
                            authLogger.error("[auth] the state before an audited change could not be read", { error, path: ctx.path });
                        }
                    }),
                    matcher: (ctx) => isAudited(ctx.path) || isCodeCheck(ctx.path),
                },
            ],
        },
        id: "neore-organization-audit",
        init: () => {
            return {
                options: {
                    databaseHooks: {
                        account: {
                            create: {
                                // A way to sign in was added to an account that exists: linking runs through the provider's callback, no route of its own.
                                after: async (account) => {
                                    const userId = text(account.userId);

                                    if (sink && userId !== undefined) {
                                        const providerId = text(account.providerId);

                                        // An organization's provider has a made-up id, which would say nothing in the log.
                                        await sink({
                                            accountId: userId,
                                            actorId: userId,
                                            kind: "account.linked",
                                            to: providerId?.startsWith(SSO_PROVIDER_PREFIX) ? "sso" : providerId,
                                        });
                                    }
                                },
                            },
                        },
                    },
                },
            };
        },
    } satisfies BetterAuthPlugin;
};

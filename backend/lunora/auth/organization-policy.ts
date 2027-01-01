/**
 * An organization's policy document: the owner writes it, every member of the
 * active organization reads it. Runs read its permission cap (`getPermissionCapQuery`);
 * the settings locks are enforced on the preference write path.
 *
 * The organization is always the caller's ACTIVE one (verified membership,
 * `resolveActiveMembership`), never an id from args, and the owner check is the
 * one `updateBillingSettings` applies.
 */
import { LunoraError, v } from "lunorash/server";

import { scheduleOrganizationHostTokenCheck } from "../acp/gateway-token-eligibility";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { callerRestrictsFull } from "../chat/lib/new-chat-mode";
import { claimFence, ORGANIZATION_POLICY_CREATE_CLAIM_TTL_MS, ORGANIZATION_POLICY_CREATE_SCOPE, releaseClaim } from "../lib/claim-once";
import { scheduleDraftRemoval } from "../drafts/policy";
import { authMutation, authQuery, internalQuery, rateLimit } from "../lib/crpc";
import { isUniqueViolation } from "../lib/error-helpers";
import { logger } from "../lib/logger";
import { MAX_LENGTH } from "../lib/validators";
import { recordAuditEvent } from "../organization-security/audit-record";
import { getMemberByOrganizationAndUser, getOrganization } from "./lib/better-auth-queries";
import { assertOwnOrganizationId } from "./lib/organization-helpers";
import { type ArchivedRetentionDays, parseOrganizationPolicy, parseOrganizationPolicyForSave, serializeOrganizationPolicy } from "./lib/organization-policy";
import { readOrganizationPermissionCap } from "./lib/permission-cap-read";
import { modelListOf, readRunPolicy } from "./lib/run-settings";
import { isTelemetryOff, isTelemetryOffInAnyOrganization } from "./lib/telemetry-policy";
import { maxThreadModeOf } from "./lib/thread-mode-ceiling";

const policyLogger = logger.scope("organization-policy");

/** The fields of a stored policy as a reader receives it: `getOrganizationPolicy` and the public API's list both answer them. */
const POLICY_FIELDS = {
    maxThreadMode: v.optional(v.union(v.literal("supervised"), v.literal("auto"))),
    models: v.optional(v.object({ allowed: v.array(v.string()) })),
    permissionCap: v.optional(v.union(v.literal("off"), v.literal("ask"), v.literal("auto"))),
    providers: v.optional(v.object({ allowed: v.array(v.string()) })),
    retention: v.optional(v.object({ archivedDays: v.union(v.literal(30), v.literal(90), v.literal(365)) })),
    schemaVersion: v.literal(1),
    settings: v.optional(v.record(v.string(), v.object({ locked: v.boolean(), value: v.boolean() }))),
    telemetry: v.optional(v.union(v.literal("off"), v.literal("on"))),
    unsentText: v.optional(v.union(v.literal("off"), v.literal("on"))),
};

/** One page of `listMemberOrganizationPoliciesQuery`: a person belongs to a handful of organizations, and a longer list is paged, never cut. */
const DEFAULT_POLICY_PAGE = 20;

const MAX_POLICY_PAGE = 25;

/**
 * Takes the exclusive admission to create an organization's first policy row, or answers `null` when another writer holds it (or has
 * already created the row). The create claim is on the writer's own shard, so two owners on different shards can both hold one and
 * both read no row; this global table's unique key is what refuses the second. A lock with no policy row behind it is a writer
 * that stopped between its two inserts: once it is older than the claim's lifetime it is taken over, and two takeovers still admit one.
 */
const takeCreationLock = async (context: MutationCtx, organizationId: string): Promise<Id<"organizationPolicyCreations"> | null> => {
    const insert = async (): Promise<Id<"organizationPolicyCreations"> | null> => {
        try {
            return await context.db.insert("organizationPolicyCreations", { createdAt: context.now, organizationId });
        } catch (error) {
            if (isUniqueViolation(error)) {
                return null;
            }

            throw error;
        }
    };
    const taken = await insert();

    if (taken !== null) {
        return taken;
    }

    const lock = await context.db.organizationPolicyCreations.findFirst({ consistency: "primary", where: { organizationId } });
    const policy = await context.db.organizationPolicies.findFirst({ consistency: "primary", where: { organizationId } });

    if (policy || !lock || lock.createdAt > context.now - ORGANIZATION_POLICY_CREATE_CLAIM_TTL_MS) {
        return null;
    }

    try {
        await context.db.delete("organizationPolicyCreations", lock._id);
    } catch (error) {
        // Another writer's takeover removed it between the read and this delete: that writer holds the admission now, so this one is refused
        // (CONFLICT) like any loser. Anything else, with the lock still there, is a real failure.
        const current = await context.db.organizationPolicyCreations.findFirst({ consistency: "primary", where: { organizationId } });

        if (current?._id === lock._id) {
            throw error;
        }

        return null;
    }

    return await insert();
};

/** The archived-chat window of a stored document; `"unreadable"` for a document that no longer parses, which any save replaces. */
const storedArchivedDays = (document: string | undefined): ArchivedRetentionDays | "unreadable" | undefined => {
    if (document === undefined) {
        return undefined;
    }

    const parsed = parseOrganizationPolicy(document);

    return parsed.ok ? parsed.policy.retention?.archivedDays : "unreadable";
};

/** The names of the policy's top-level fields a save changed, for the audit log: never their values. */
const changedPolicyFields = (before: string | undefined, after: string): string => {
    const fieldsOf = (document: string | undefined): Map<string, string> => {
        try {
            return new Map(Object.entries(JSON.parse(document ?? "{}") as object).map(([field, value]) => [field, JSON.stringify(value)]));
        } catch {
            return new Map();
        }
    };
    const [old, current] = [fieldsOf(before), fieldsOf(after)];

    return [...new Set([...old.keys(), ...current.keys()])]
        .filter((field) => old.get(field) !== current.get(field))
        .toSorted((left, right) => left.localeCompare(right))
        .join(",");
};

/**
 * Replace the active organization's policy. Owner only. The document is raw
 * JSON text: it is parsed by `parseOrganizationPolicy`, which refuses what a
 * validator would silently strip, and nothing invalid is ever stored.
 *
 * A writer that loaded the policy first names what it loaded: `organizationId` (the space its form was for, which a switched
 * session must not redirect) and `expectedRevision` (the revision it read, `0` for none). A save over any other revision is
 * refused with CONFLICT and writes nothing, so an editor never overwrites a change it did not see. Both are optional: a caller
 * that names neither replaces whatever is there, as before.
 *
 * A save that turns on the deletion of the members' archived chats (`retention`), or changes its time, also carries `retentionConfirmed`:
 * only the card that showed the owner how many chats would go sends it, so no other editor of the document turns it on in passing.
 */
export const setOrganizationPolicy = authMutation
    .use(rateLimit("organization/policy"))
    .input({
        document: v.string().max(MAX_LENGTH.document),
        expectedRevision: v.optional(v.number()),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        retentionConfirmed: v.optional(v.boolean()),
    })
    .output(v.object({ revision: v.number() }))
    .mutation(async ({ args, ctx: context }) => {
        const organizationId = context.user.activeOrganization?.id;

        if (!organizationId) {
            throw new LunoraError("FORBIDDEN", "No active organization");
        }

        assertOwnOrganizationId(context.user, args.organizationId);

        if (context.user.activeOrganization?.role !== "owner") {
            throw new LunoraError("FORBIDDEN", "Only organization owners can change the organization policy");
        }

        const parsed = parseOrganizationPolicyForSave(args.document);

        if (!parsed.ok) {
            throw new LunoraError("BAD_REQUEST", parsed.error);
        }

        const findRow = async () => await context.db.organizationPolicies.findFirst({ where: { organizationId } });
        let existing = await findRow();
        let createClaimedAt: number | null = null;

        // Checked against every read of the row, the one after a lost create claim included: a first write that lost the race
        // to another's insert has not seen that document either.
        const assertExpectedRevision = () => {
            if (args.expectedRevision !== undefined && args.expectedRevision !== (existing?.revision ?? 0)) {
                throw new LunoraError("CONFLICT", "The organization's policy changed since you opened it. Reload it to see the change.");
            }
        };

        assertExpectedRevision();

        // The organizationId index is not unique and global-table operations are not one transaction, so two first
        // writes through different shards could both insert revision 1. Only the writer that wins the claim creates.
        if (!existing) {
            createClaimedAt = await claimFence(context, ORGANIZATION_POLICY_CREATE_SCOPE, organizationId, {
                ttlMs: ORGANIZATION_POLICY_CREATE_CLAIM_TTL_MS,
            });

            if (createClaimedAt === null) {
                existing = await findRow();

                if (!existing) {
                    throw new LunoraError("CONFLICT", "The organization's policy is being created; try again.");
                }

                assertExpectedRevision();
            }
        }

        const archivedDays = parsed.policy.retention?.archivedDays;
        const retentionChanged = archivedDays !== storedArchivedDays(existing?.document);

        // Turning the deletion off, or leaving it as it is, needs none of this.
        if (retentionChanged && archivedDays !== undefined) {
            if (args.retentionConfirmed !== true) {
                throw new LunoraError("BAD_REQUEST", "Deleting archived chats is turned on from its own card, which shows how many would be deleted.");
            }

            // The owner's own decision: an admin acting as them, or an app's session, may only take it back.
            if (await callerRestrictsFull(context)) {
                throw new LunoraError("FORBIDDEN", "Deleting archived chats cannot be turned on from an impersonated or grant session");
            }
        }

        const revision = (existing?.revision ?? 0) + 1;
        const row = {
            document: serializeOrganizationPolicy(parsed.policy),
            revision,
            schemaVersion: parsed.policy.schemaVersion,
            updatedAt: context.now,
            // A notice sent to a member before this change no longer counts (`chat/lib/archive-retention-logic.ts`).
            ...(retentionChanged && { retentionChangedAt: context.now }),
        };

        if (existing) {
            // Global-table operations are not one transaction, so another owner's write can land after the read above. The
            // patch only applies while the stored revision is still the one this writer read; otherwise the newer
            // document stays and this writer is told to retry, rather than answering a revision another writer also got.
            const { applied } = await context.db.patchIf("organizationPolicies", existing._id, { patch: row, where: { revision: existing.revision } });

            if (!applied) {
                throw new LunoraError("CONFLICT", "The organization's policy changed while it was being saved; try again.");
            }
        } else {
            // The claim guards an insert that did not happen, so give it back: a retry creates the row now instead of waiting out the
            // claim's TTL. The fence keeps a late release from removing a newer writer's claim, and a failed release must not hide the
            // error that follows.
            const giveBackClaim = async () => {
                if (createClaimedAt !== null) {
                    await releaseClaim(context, ORGANIZATION_POLICY_CREATE_SCOPE, organizationId, createClaimedAt).catch(() => undefined);
                }
            };
            const lockId = await takeCreationLock(context, organizationId);

            if (lockId === null) {
                await giveBackClaim();

                throw new LunoraError("CONFLICT", "The organization's policy changed while it was being saved; try again.");
            }

            try {
                await context.db.insert("organizationPolicies", { ...row, organizationId });
            } catch (error) {
                // The admission guards an insert that did not happen: a retry must not wait for it to go stale.
                await context.db.delete("organizationPolicyCreations", lockId).catch(() => undefined);
                await giveBackClaim();

                throw error;
            }
        }

        // A cap lowered from `auto` ends the organization's members' gateway tokens (`acp/gateway-token-eligibility.ts`).
        await scheduleOrganizationHostTokenCheck(context, organizationId);

        // Turned off: what its members typed and did not send leaves the server (`drafts/policy.ts`).
        if (parsed.policy.unsentText === "off") {
            await scheduleDraftRemoval(context, organizationId);
        }

        await recordAuditEvent(context, organizationId, {
            actorId: context.user.userId,
            kind: "policy.changed",
            to: changedPolicyFields(existing?.document, row.document),
            viaSupport: Boolean(context.user.impersonatedBy),
        });

        context.log.event("organization.set_policy", { organizationId, revision });

        return { revision };
    });

/**
 * The active organization's policy and its revision. Every answer names the space it was read in (`organizationId`: `null` for the
 * personal space), so a reader that asked for another (a session switched elsewhere meanwhile) can tell an answer for another space
 * from an empty one: `policy` is `null` when the caller has no active organization or the organization has set none, and
 * `revision` and `updatedAt` come with a policy only. A stored policy that no longer parses answers `policy: null` with `unreadable: true`
 * and its revision, so an owner can save a new one over it.
 */
export const getOrganizationPolicy = authQuery
    .output(
        v.object({
            canEdit: v.optional(v.boolean()),
            organizationId: v.union(v.string(), v.null()),
            policy: v.union(v.object({ ...POLICY_FIELDS }), v.null()),
            revision: v.optional(v.number()),
            unreadable: v.optional(v.boolean()),
            updatedAt: v.optional(v.number()),
        }),
    )
    .query(async ({ ctx: context }) => {
        const organizationId = context.user.activeOrganization?.id;

        if (!organizationId) {
            return { organizationId: null, policy: null };
        }

        // The same test `setOrganizationPolicy` applies, so a screen offers an edit exactly to the caller the write accepts.
        const canEdit = context.user.activeOrganization?.role === "owner";

        // From the primary, as a run reads it: a lock an owner just set must show on the page as it holds for the next run.
        const row = await context.db.organizationPolicies.findFirst({ consistency: "primary", where: { organizationId } });

        if (!row) {
            return { canEdit, organizationId, policy: null };
        }

        const parsed = parseOrganizationPolicy(row.document);

        if (!parsed.ok) {
            policyLogger.error("A stored organization policy no longer parses", { organizationId, reason: parsed.error });

            // Answered, not thrown: the owner replaces it from the screen. A reader treats `unreadable` as "cannot be told" (the
            // settings switches stay read-only, as a failed read leaves them), never as "no policy".
            return { canEdit, organizationId, policy: null, revision: row.revision, unreadable: true, updatedAt: row.updatedAt };
        }

        return { canEdit, organizationId, policy: parsed.policy, revision: row.revision, updatedAt: row.updatedAt };
    });

/**
 * The policies of the organizations a user belongs to, one page at a time, or of one of them (`organizationId`; a user who is not a
 * member gets nothing, as if it did not exist). Internal: the public API's `GET /policy`, whose key resolves to a user with no
 * session and so no active organization. Membership is read from the primary: a person just removed from an organization reads
 * nothing of it. A policy that no longer parses is reported as `unreadable` (a run treats it as fail-closed), never skipped or
 * guessed at.
 */
export const listMemberOrganizationPoliciesQuery = internalQuery
    .input({
        cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
        limit: v.optional(v.number()),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            entries: v.array(
                v.object({
                    canEdit: v.boolean(),
                    organizationId: v.string(),
                    organizationName: v.string(),
                    organizationSlug: v.union(v.string(), v.null()),
                    policy: v.union(v.object({ ...POLICY_FIELDS }), v.null()),
                    revision: v.union(v.number(), v.null()),
                    role: v.string(),
                    unreadable: v.boolean(),
                    updatedAt: v.union(v.number(), v.null()),
                }),
            ),
            isDone: v.boolean(),
        }),
    )
    .query(async ({ args, ctx: context }) => {
        const named = args.organizationId ? await getMemberByOrganizationAndUser(context, args.organizationId, args.userId, "primary") : null;
        const memberships = args.organizationId
            ? { continueCursor: null, isDone: true, page: named ? [named] : [] }
            : await context.db.member.findMany({
                  consistency: "primary",
                  cursor: args.cursor ?? null,
                  limit: Math.min(Math.max(Math.trunc(args.limit ?? DEFAULT_POLICY_PAGE), 1), MAX_POLICY_PAGE),
                  where: { userId: args.userId },
              });
        const entries = [];

        for (const membership of memberships.page) {
            const organization = await getOrganization(context, membership.organizationId);

            if (!organization) {
                continue;
            }

            const row = await context.db.organizationPolicies.findFirst({ consistency: "primary", where: { organizationId: membership.organizationId } });
            const parsed = row ? parseOrganizationPolicy(row.document) : null;

            entries.push({
                canEdit: membership.role === "owner",
                organizationId: membership.organizationId,
                organizationName: organization.name,
                organizationSlug: organization.slug ?? null,
                policy: parsed?.ok ? parsed.policy : null,
                revision: row?.revision ?? null,
                role: membership.role,
                unreadable: parsed !== null && !parsed.ok,
                updatedAt: row?.updatedAt ?? null,
            });
        }

        return { continueCursor: memberships.continueCursor ?? null, entries, isDone: memberships.isDone };
    });

/**
 * Whether an organization turned telemetry off for the caller, which the apps read before they send an analytics event or a crash
 * report. By default the active organization decides. `anyOrganization`: every organization the caller belongs to is asked, for an app
 * that has no active one to report from (the phone). `organizationId` names the space answered for, so an answer that crossed a switch
 * of organizations is not applied to the other. A policy that cannot be read is off.
 */
export const getTelemetryPolicy = authQuery
    .input({ anyOrganization: v.optional(v.boolean()) })
    .output(v.object({ off: v.boolean(), organizationId: v.union(v.string(), v.null()) }))
    .query(async ({ args, ctx: context }) => {
        const organizationId = context.user.activeOrganization?.id ?? null;
        const off = args.anyOrganization
            ? await isTelemetryOffInAnyOrganization(context, context.user.userId)
            : isTelemetryOff(await readRunPolicy(context, context.user.userId, organizationId));

        return { off, organizationId };
    });

/**
 * The broadest tool mode an organization's runs may use (`org-policy.md` §6a), read by the agent's tool assembly.
 * Internal: runs read it, no client calls it. A policy that cannot be read caps its runs at `ask`.
 */
export const getPermissionCapQuery = internalQuery
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.literal("off"), v.literal("ask"), v.literal("auto")))
    .query(async ({ args, ctx: context }) => await readOrganizationPermissionCap(context, args.organizationId));

/**
 * What the organization's policy says about the models a run may use (`modelListOf`): nothing, the allowed models and/or providers, or that every
 * model call is refused (a policy that cannot be read). `policyUserId` is whose membership decides whether it applies: the
 * thread's owner for a run on a thread, never a collaborator outside the organization. Internal: every model call of an
 * organization's space reads it through `loadModelFilterRules`.
 */
export const getOrganizationModelListQuery = internalQuery
    .input({ organizationId: v.string().max(MAX_LENGTH.id), policyUserId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.union(
            v.object({ kind: v.literal("none") }),
            v.object({ kind: v.literal("refused") }),
            v.object({ allowed: v.optional(v.array(v.string())), kind: v.literal("list"), providers: v.optional(v.array(v.string())) }),
        ),
    )
    .query(async ({ args, ctx: context }) => {
        const state = modelListOf(await readRunPolicy(context, args.policyUserId, args.organizationId));

        return state.kind === "list"
            ? {
                  kind: "list" as const,
                  ...(state.allowed && { allowed: [...state.allowed] }),
                  ...(state.providers && { providers: [...state.providers] }),
              }
            : state;
    });

/**
 * The ceiling on the permission mode of a run that reads no thread mode of its own: a headless run (trigger, task, sub-agent,
 * pull request wake) and an interactive one with no chat, in the space its permission cap was read in. `null` is no ceiling. A policy
 * that cannot be read, or a lookup that failed, is `supervised` (`maxThreadModeOf`). A person who left the organization is in no policy.
 */
export const getThreadModeCeilingQuery = internalQuery
    .input({ organizationId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.literal("supervised"), v.literal("auto"), v.null()))
    .query(async ({ args, ctx: context }) => maxThreadModeOf(await readRunPolicy(context, args.userId, args.organizationId)) ?? null);

/**
 * Whether a user is still a member of an organization. Internal: a headless run (a trigger, task, eval or sub-agent that
 * outlived its owner's membership) checks it before the run files a thread under that organization.
 */
export const isOrganizationMemberQuery = internalQuery
    .input({ organizationId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args, ctx: context }) => (await getMemberByOrganizationAndUser(context, args.organizationId, args.userId, "primary")) !== null);

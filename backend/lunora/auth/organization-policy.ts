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

import { claimFence, ORGANIZATION_POLICY_CREATE_CLAIM_TTL_MS, ORGANIZATION_POLICY_CREATE_SCOPE, releaseClaim } from "../lib/claim-once";
import { authMutation, authQuery, internalQuery, rateLimit } from "../lib/crpc";
import { logger } from "../lib/logger";
import { MAX_LENGTH } from "../lib/validators";
import { getMemberByOrganizationAndUser, getMembersByUserId } from "./lib/better-auth-queries";
import { parseOrganizationPolicy, parseOrganizationPolicyForSave, serializeOrganizationPolicy } from "./lib/organization-policy";
import { readOrganizationPermissionCap } from "./lib/permission-cap-read";
import { modelListOf, readRunPolicy } from "./lib/run-settings";
import { isTelemetryOff, isTelemetryOffInAnyOrganization } from "./lib/telemetry-policy";
import { maxThreadModeOf } from "./lib/thread-mode-ceiling";

const policyLogger = logger.scope("organization-policy");

/**
 * Replace the active organization's policy. Owner only. The document is raw
 * JSON text: it is parsed by `parseOrganizationPolicy`, which refuses what a
 * validator would silently strip, and nothing invalid is ever stored. With `expectedRevision` (0: none stored), a save over a policy
 * that is no longer the one the owner edited is refused.
 */
export const setOrganizationPolicy = authMutation
    .use(rateLimit("organization/policy"))
    .input({ document: v.string().max(MAX_LENGTH.document), expectedRevision: v.optional(v.number()) })
    .output(v.object({ revision: v.number() }))
    .mutation(async ({ args, ctx: context }) => {
        const organizationId = context.user.activeOrganization?.id;

        if (!organizationId) {
            throw new LunoraError("FORBIDDEN", "No active organization");
        }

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
            }
        }

        if (args.expectedRevision !== undefined && args.expectedRevision !== (existing?.revision ?? 0)) {
            if (createClaimedAt !== null) {
                await releaseClaim(context, ORGANIZATION_POLICY_CREATE_SCOPE, organizationId, createClaimedAt).catch(() => undefined);
            }

            throw new LunoraError("CONFLICT", "The organization's policy was changed since you opened it.");
        }

        const revision = (existing?.revision ?? 0) + 1;
        const row = {
            document: serializeOrganizationPolicy(parsed.policy),
            revision,
            schemaVersion: parsed.policy.schemaVersion,
            updatedAt: context.now,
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
            try {
                await context.db.insert("organizationPolicies", { ...row, organizationId });
            } catch (error) {
                // The claim guards an insert that did not happen, so give it back: a retry creates the row now instead of
                // waiting out the claim's TTL. The fence keeps a late release from removing a newer writer's claim, and a
                // failed release must not hide the insert error.
                if (createClaimedAt !== null) {
                    await releaseClaim(context, ORGANIZATION_POLICY_CREATE_SCOPE, organizationId, createClaimedAt).catch(() => undefined);
                }

                throw error;
            }
        }

        context.log.event("organization.set_policy", { organizationId, revision });

        return { revision };
    });

/**
 * The active organization's policy and its revision. Every answer names the space it was read in (`organizationId`: `null` for the
 * personal space), so a reader that asked for another (a session switched elsewhere meanwhile) can tell an answer for another space
 * from an empty one: `policy` is `null` when the caller has no active organization or the organization has set none, and
 * `revision` and `updatedAt` come with a policy only.
 */
export const getOrganizationPolicy = authQuery
    .output(
        v.object({
            isOwner: v.boolean(),
            organizationId: v.union(v.string(), v.null()),
            policy: v.union(
                v.object({
                    maxThreadMode: v.optional(v.union(v.literal("supervised"), v.literal("auto"))),
                    models: v.optional(v.object({ allowed: v.array(v.string()) })),
                    permissionCap: v.optional(v.union(v.literal("off"), v.literal("ask"), v.literal("auto"))),
                    providers: v.optional(v.object({ allowed: v.array(v.string()) })),
                    schemaVersion: v.literal(1),
                    settings: v.optional(v.record(v.string(), v.object({ locked: v.boolean(), value: v.boolean() }))),
                    telemetry: v.optional(v.union(v.literal("off"), v.literal("on"))),
                }),
                v.null(),
            ),
            revision: v.optional(v.number()),
            updatedAt: v.optional(v.number()),
        }),
    )
    .query(async ({ ctx: context }) => {
        const organizationId = context.user.activeOrganization?.id;

        if (!organizationId) {
            return { isOwner: false, organizationId: null, policy: null };
        }

        const isOwner = context.user.activeOrganization?.role === "owner";
        // From the primary, as a run reads it: a lock an owner just set must show on the page as it holds for the next run.
        const row = await context.db.organizationPolicies.findFirst({ consistency: "primary", where: { organizationId } });

        if (!row) {
            return { isOwner, organizationId, policy: null };
        }

        const parsed = parseOrganizationPolicy(row.document);

        if (!parsed.ok) {
            policyLogger.error("A stored organization policy no longer parses", { organizationId, reason: parsed.error });

            throw new LunoraError("INTERNAL", "The organization policy could not be read");
        }

        return { isOwner, organizationId, policy: parsed.policy, revision: row.revision, updatedAt: row.updatedAt };
    });

/** Ids one `in` read takes: D1 binds at most 100 values a statement. */
const ID_BATCH = 90;

/**
 * The policy of every organization the caller belongs to: for a caller with no active one (an API key), and for an owner whose stored
 * policy can no longer be read (`getOrganizationPolicy` refuses it). `readable: false` is such a policy, whose limits hold at their
 * strictest; only an owner gets its text, to repair it.
 */
export const listMyOrganizationPolicies = authQuery
    .output(
        v.array(
            v.object({
                document: v.union(v.string(), v.null()),
                name: v.string(),
                organizationId: v.string(),
                readable: v.boolean(),
                revision: v.union(v.number(), v.null()),
                role: v.string(),
                updatedAt: v.union(v.number(), v.null()),
            }),
        ),
    )
    .query(async ({ ctx: context }) => {
        const memberships = await getMembersByUserId(context, context.user.userId);
        const names = new Map<string, string>();
        const policies = new Map<string, { document: string; revision: number; updatedAt: number }>();

        for (let start = 0; start < memberships.length; start += ID_BATCH) {
            const ids = memberships.slice(start, start + ID_BATCH).map(({ organizationId }) => organizationId);
            const [organizations, rows] = await Promise.all([
                context.db.organization.findMany({ where: { _id: { in: ids.map((id) => context.db.asId("organization", id)) } } }),
                context.db.organizationPolicies.findMany({ consistency: "primary", where: { organizationId: { in: ids } } }),
            ]);

            for (const { _id, name } of organizations.page) {
                names.set(_id, name);
            }

            for (const row of rows.page) {
                policies.set(row.organizationId, row);
            }
        }

        return memberships.flatMap(({ organizationId, role }) => {
            const name = names.get(organizationId);

            // A membership can outlive its organization until the erasure reaches it.
            if (name === undefined) {
                return [];
            }

            const row = policies.get(organizationId);
            const readable = !row || parseOrganizationPolicy(row.document).ok;

            return [
                {
                    document: readable || role === "owner" ? (row?.document ?? null) : null,
                    name,
                    organizationId,
                    readable,
                    revision: row?.revision ?? null,
                    role,
                    updatedAt: row?.updatedAt ?? null,
                },
            ];
        });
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

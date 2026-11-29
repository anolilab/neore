/**
 * The organization policy as a run reads it. Every run-path read of a managed setting (`MANAGED_SETTINGS`) goes through
 * `runSetting`, so a lock overrides what the user stored before it was set, and a default fills a setting the user never chose.
 *
 * The policy applies to a run in the organization's space only: a run with no organization reads no policy and keeps the
 * user's own value. A policy that cannot be read fails in the direction the entry went: a LOCKED setting takes its
 * `SAFE_VALUE`, a default is not applied and the user's value stands (decision 2 of `org-policy.md`).
 */
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { logger } from "../../lib/logger";
import type { ManagedSettingKey, OrganizationPolicy } from "./organization-policy";
import { effectiveSetting, isManagedSetting, readPolicyState } from "./organization-policy";

const policyLogger = logger.scope("organization-policy");

/** What a locked setting reads as when its policy cannot be read: the value that grants nothing the person did not choose. */
export const SAFE_VALUE = {
    autoApproveLowRisk: false,
    dailyBriefEnabled: false,
    memoryEnabled: false,
    resumeInterruptedRuns: false,
    threadSummariesEnabled: false,
} as const satisfies Record<ManagedSettingKey, boolean>;

export type RunPolicy =
    | { kind: "none" }
    | { kind: "policy"; policy: OrganizationPolicy }
    /** `locked`: the keys the stored text still marks locked, or `"all"` when it says nothing usable (every entry is then treated as locked). */
    | { kind: "unreadable"; locked: ReadonlySet<string> | "all" };

export const NO_RUN_POLICY: RunPolicy = { kind: "none" };

/** The space a run is in: its thread's organization, else the one a temporary chat started in, else the one the run was started from. */
export const policyOrganizationOf = (
    thread: Pick<Doc<"threads">, "capOrganizationId" | "organizationId"> | null | undefined,
    startedIn?: string | null,
): string | null => thread?.organizationId ?? thread?.capOrganizationId ?? startedIn ?? null;

/**
 * The keys a stored document that no longer parses still marks `locked: true`, read without the strict parser. Only ever
 * tightens: anything it cannot make sense of counts every key as locked.
 */
const salvageLockedKeys = (document: string): ReadonlySet<string> | "all" => {
    let parsed: unknown;

    try {
        parsed = JSON.parse(document);
    } catch {
        return "all";
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return "all";
    }

    const { settings } = parsed as { settings?: unknown };

    if (settings === undefined) {
        return new Set();
    }

    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
        return "all";
    }

    return new Set(
        Object.entries(settings).flatMap(([key, entry]) => (isManagedSetting(key) && (entry as { locked?: unknown } | null)?.locked === true ? [key] : [])),
    );
};

/**
 * What the organization's policy says for a run in `organizationId`. Never throws: a read that fails is `unreadable` for
 * every key. Read from the primary, as the cap is: a lock an admin just set must hold for the next run.
 */
export const readRunPolicy = async (context: Pick<QueryCtx, "db">, organizationId: string | null | undefined): Promise<RunPolicy> => {
    if (!organizationId) {
        return NO_RUN_POLICY;
    }

    try {
        const row = await context.db.organizationPolicies.findFirst({ consistency: "primary", where: { organizationId } });

        if (!row) {
            return NO_RUN_POLICY;
        }

        const state = readPolicyState(row.document);

        if (state.kind === "policy") {
            return state;
        }

        policyLogger.error("A stored organization policy no longer parses; its locked settings read as off", { organizationId });

        return { kind: "unreadable", locked: salvageLockedKeys(row.document) };
    } catch (error: unknown) {
        policyLogger.warn("The organization policy could not be read; its locked settings read as off", { error, organizationId });

        return { kind: "unreadable", locked: "all" };
    }
};

/**
 * The value a run uses for `key`, given the user's stored value (`undefined`: never chosen). Callers keep their own meaning
 * for an `undefined` result (`?? false`, `!== false`), so pass the raw stored value, not one already defaulted.
 */
export const runSetting = (key: ManagedSettingKey, stored: boolean | undefined, policy: RunPolicy): boolean | undefined => {
    if (policy.kind === "none") {
        return stored;
    }

    if (policy.kind === "policy") {
        return effectiveSetting(key, stored, policy);
    }

    return policy.locked === "all" || policy.locked.has(key) ? SAFE_VALUE[key] : stored;
};

/** `runSetting` for a caller with a database and an organization: reads the policy only when there is an organization. */
export const readRunSetting = async (
    context: Pick<QueryCtx, "db">,
    organizationId: string | null | undefined,
    key: ManagedSettingKey,
    stored: boolean | undefined,
): Promise<boolean | undefined> => runSetting(key, stored, await readRunPolicy(context, organizationId));

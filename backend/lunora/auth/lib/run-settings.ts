/**
 * The organization policy as a run reads it. Every run-path read of a managed setting (`MANAGED_SETTINGS`) goes through
 * `runSetting`, so a lock overrides what the user stored before it was set, and a default fills a setting the user never chose.
 *
 * The policy applies to a run in the organization's space only: a run with no organization reads no policy and keeps the
 * user's own value. A policy that cannot be read fails closed only for the locks that can still be read: such a setting
 * takes its `SAFE_VALUE`, and every other setting, defaults included, keeps the user's own value.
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
    /** `locked`: the keys the stored text still marks locked; none when it says nothing usable. */
    | { kind: "unreadable"; locked: ReadonlySet<string> };

export const NO_RUN_POLICY: RunPolicy = { kind: "none" };

/**
 * The space of a job that belongs to the person and not to a run: the daily brief, memory reflection, import and schedule
 * ideas work on the whole account, across every chat, so they run in no organization's space and read no policy. Their
 * lock holds at write time (`assertSettingsWritable`). A job tied to one chat takes that chat's space instead.
 */
export const PERSONAL_SPACE = null;

/** The space a run is in: its thread's organization, else the one a temporary chat started in, else the one the run was started from. */
export const policyOrganizationOf = (
    thread: Pick<Doc<"threads">, "capOrganizationId" | "organizationId"> | null | undefined,
    startedIn?: string | null,
): string | null => thread?.organizationId ?? thread?.capOrganizationId ?? startedIn ?? null;

/** The keys a stored document that no longer parses still marks `locked: true`, read without the strict parser. None when it is not JSON. */
const salvageLockedKeys = (document: string): ReadonlySet<string> => {
    let parsed: unknown;

    try {
        parsed = JSON.parse(document);
    } catch {
        return new Set();
    }

    const settings = (parsed as { settings?: unknown } | null)?.settings;

    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
        return new Set();
    }

    return new Set(
        Object.entries(settings).flatMap(([key, entry]) => (isManagedSetting(key) && (entry as { locked?: unknown } | null)?.locked === true ? [key] : [])),
    );
};

/**
 * What the organization's policy says for a run in `organizationId`. Never throws: a read that fails is `unreadable` with
 * no known lock. Read from the primary, as the cap is: a lock an admin just set must hold for the next run.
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

        policyLogger.error("A stored organization policy no longer parses; only the locks that can still be read apply", { organizationId });

        return { kind: "unreadable", locked: salvageLockedKeys(row.document) };
    } catch (error: unknown) {
        policyLogger.warn("The organization policy could not be read; the person's own values apply", { error, organizationId });

        return { kind: "unreadable", locked: new Set() };
    }
};

/** `readRunPolicy` for the space of a thread when one is named (`policyOrganizationOf`), else for `startedIn`. A thread that cannot be read leaves `startedIn`. */
export const readThreadPolicy = async (
    context: Pick<QueryCtx, "db">,
    threadId: Doc<"threads">["_id"] | undefined,
    startedIn: string | null | undefined,
): Promise<RunPolicy> => {
    const thread = threadId ? await context.db.get("threads", threadId).catch(() => null) : null;

    return await readRunPolicy(context, policyOrganizationOf(thread, startedIn));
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

    return policy.locked.has(key) ? SAFE_VALUE[key] : stored;
};

/** `readRunSetting` in the space of a thread (`policyOrganizationOf`): the thread's organization, else the one the run started in. */
export const readThreadSetting = async (
    context: Pick<QueryCtx, "db">,
    threadId: Doc<"threads">["_id"],
    startedIn: string | null | undefined,
    key: ManagedSettingKey,
    stored: boolean | undefined,
): Promise<boolean | undefined> => await readRunSetting(context, policyOrganizationOf(await context.db.get("threads", threadId), startedIn), key, stored);

/** `runSetting` for a caller with a database and an organization: reads the policy only when there is an organization. */
export const readRunSetting = async (
    context: Pick<QueryCtx, "db">,
    organizationId: string | null | undefined,
    key: ManagedSettingKey,
    stored: boolean | undefined,
): Promise<boolean | undefined> => runSetting(key, stored, await readRunPolicy(context, organizationId));

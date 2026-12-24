/**
 * The organization policy as a run reads it. Every run-path read of a managed setting (`MANAGED_SETTINGS`) goes through
 * `runSetting`, so a lock overrides what the user stored before it was set, and a default fills a setting the user never chose.
 *
 * The policy applies to a run in the organization's space only, and only for a member: a run with no organization, or one
 * by a person who has left it, reads no policy and keeps the user's own value. A stored document that cannot be parsed fails
 * closed only for the locks it can still state: such a setting takes its `SAFE_VALUE`, and every other setting, defaults
 * included, keeps the user's own value. A lookup that failed outright knows nothing, not even whether a lock exists: every
 * managed setting reads as its `SAFE_VALUE` for that run.
 */
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { logger } from "../../lib/logger";
import { getMemberByOrganizationAndUser } from "./better-auth-queries";
import type { ManagedSettingKey, OrganizationPolicy } from "./organization-policy";
import { effectiveSetting, isManagedSetting, MANAGED_SETTINGS, readPolicyState } from "./organization-policy";

const policyLogger = logger.scope("organization-policy");

/** What a locked setting reads as when its policy cannot be read: the value that grants nothing the person did not choose. */
export const SAFE_VALUE = {
    autoApproveLowRisk: false,
    dailyBriefEnabled: false,
    memoryEnabled: false,
    resumeInterruptedRuns: false,
    // Protective, not off: a policy that cannot be read keeps the person's terms out of media, whatever their own choice.
    sensitiveTermsInMedia: true,
    threadSummariesEnabled: false,
} as const satisfies Record<ManagedSettingKey, boolean>;

export type RunPolicy =
    | { kind: "none" }
    | { kind: "policy"; policy: OrganizationPolicy }
    /**
     * `locked`: the keys the stored text still marks locked; none when it says nothing usable. `failed`: the read itself failed, so
     * nothing is known of the policy (not even that it exists): a gate that must not open on a guess refuses.
     */
    | {
          failed?: true;
          kind: "unreadable";
          locked: ReadonlySet<string>;
          /** The allow-list of models the stored text still states unambiguously; absent when it states none (`modelListOf`). */
          models?: ReadonlyArray<string>;
          /** The same for the allow-list of providers (`providers.allowed`). */
          providers?: ReadonlyArray<string>;
      };

export const NO_RUN_POLICY: RunPolicy = { kind: "none" };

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

    // JSON.parse keeps the LAST of a repeated key, so a later entry may have replaced a locked one: the document cannot say which
    // locks it means, and every managed setting counts as locked.
    // An escaped name (a backslash-u sequence) can spell a key the text search cannot see, so any escape in the document is ambiguous too.
    const repeated =
        document.includes(String.raw`\u`) ||
        Object.keys(MANAGED_SETTINGS).some((key) => (document.match(new RegExp(String.raw`"${key}"\s*:`, "g"))?.length ?? 0) > 1);

    if (repeated) {
        return new Set(Object.keys(MANAGED_SETTINGS));
    }

    return new Set(
        Object.entries(settings).flatMap(([key, entry]) => (isManagedSetting(key) && (entry as { locked?: unknown } | null)?.locked === true ? [key] : [])),
    );
};

/** The ids of a `{ allowed: [...] }` list, or `undefined` when it is empty or holds anything but ids. */
const allowListOf = (value: unknown): ReadonlyArray<string> | undefined => {
    const allowed = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { allowed?: unknown }).allowed : undefined;

    return Array.isArray(allowed) && allowed.length > 0 && allowed.every((entry) => typeof entry === "string" && entry !== "")
        ? (allowed as string[])
        : undefined;
};

/**
 * The allow-lists (`models.allowed`, `providers.allowed`) a stored document that no longer parses still states. Each list present in
 * the document must be readable from its text with certainty, or nothing is returned (a gate then refuses): not JSON, a list that is
 * empty or holds anything but ids, a repeated `models` / `providers` / `allowed` key (JSON.parse keeps the last, so the earlier one is
 * unknown) or any escape sequence (a name could be spelled where the text search cannot see it). A list the document does not
 * mention at all is not in force.
 */
const salvageAllowLists = (document: string): { models?: ReadonlyArray<string>; providers?: ReadonlyArray<string> } => {
    let parsed: unknown;

    try {
        parsed = JSON.parse(document);
    } catch {
        return {};
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return {};
    }

    const count = (key: string): number => document.match(new RegExp(String.raw`"${key}"\s*:`, "g"))?.length ?? 0;
    const objects = ["models", "providers"].filter(
        (key) => allowListOf(Object.hasOwn(parsed, key) ? (parsed as Record<string, unknown>)[key] : undefined) !== undefined,
    );
    // Each readable list holds one `allowed`; a second one anywhere is a repeat whose earlier value is unknown.
    const repeated = document.includes(String.raw`\u`) || count("models") > 1 || count("providers") > 1 || count("allowed") > objects.length;

    if (repeated) {
        return {};
    }

    const found: { models?: ReadonlyArray<string>; providers?: ReadonlyArray<string> } = {};

    for (const key of ["models", "providers"] as const) {
        if (!Object.hasOwn(parsed, key)) {
            continue;
        }

        const list = allowListOf((parsed as Record<string, unknown>)[key]);

        // A list that is stated but cannot be read leaves the whole document unreadable: the gate refuses rather than skip it.
        if (list === undefined) {
            return {};
        }

        found[key] = list;
    }

    return found;
};

/**
 * Whether `userId` still belongs to `organizationId`, read from the primary as a removal is enforced. A membership that
 * cannot be read counts as one: a lock must not lapse because a read failed.
 */
const stillMember = async (context: Pick<QueryCtx, "db">, organizationId: string, userId: string): Promise<boolean> => {
    try {
        return (await getMemberByOrganizationAndUser(context as QueryCtx, organizationId, userId, "primary")) !== null;
    } catch (error: unknown) {
        policyLogger.warn("The organization membership could not be read; the policy applies", { error, organizationId });

        return true;
    }
};

/**
 * What the organization's policy says for a run of `userId` in `organizationId`. Never throws: a read that fails is
 * `unreadable` with no known lock. Read from the primary, as the cap is: a lock an admin just set must hold for the next run.
 * A person who left the organization is in no policy: the chat they filed under it is still theirs. A read for a thread names
 * the thread's owner here, not whoever sends in it: a collaborator outside the organization does not lift its locks.
 */
export const readRunPolicy = async (context: Pick<QueryCtx, "db">, userId: string, organizationId: string | null | undefined): Promise<RunPolicy> => {
    if (!organizationId) {
        return NO_RUN_POLICY;
    }

    try {
        // Side by side: the membership read adds no wait to the policy read.
        // A failed policy read is held back until the membership is known: a person who is no longer a member is in no policy.
        const [member, read] = await Promise.all([
            stillMember(context, organizationId, userId),
            context.db.organizationPolicies
                .findFirst({ consistency: "primary", where: { organizationId } })
                .then((found) => {
                    return { ok: true as const, row: found };
                })
                .catch((error: unknown) => {
                    return { error, ok: false as const };
                }),
        ]);

        if (!member) {
            return NO_RUN_POLICY;
        }

        if (!read.ok) {
            throw read.error;
        }

        const { row } = read;

        if (!row) {
            return NO_RUN_POLICY;
        }

        const state = readPolicyState(row.document);

        if (state.kind === "policy") {
            return state;
        }

        policyLogger.error("A stored organization policy no longer parses; only the locks that can still be read apply", { organizationId });

        const { models, providers } = salvageAllowLists(row.document);

        return { kind: "unreadable", locked: salvageLockedKeys(row.document), ...(models && { models }), ...(providers && { providers }) };
    } catch (error: unknown) {
        policyLogger.warn("The organization policy could not be read; managed settings read as their safe values", { error, organizationId });

        return { failed: true, kind: "unreadable", locked: new Set() };
    }
};

/** The policy with its defaults dropped: only the locks remain, for a reader that cannot see what the person chose. */
const locksOnly = (policy: RunPolicy): RunPolicy => {
    if (policy.kind !== "policy") {
        return policy;
    }

    const settings = Object.fromEntries(Object.entries(policy.policy.settings ?? {}).filter(([, entry]) => entry?.locked === true));

    return { kind: "policy", policy: { ...policy.policy, settings } };
};

/**
 * `readRunPolicy` for the space of a thread when one is named (`policyOrganizationOf`), else for `startedIn`. A thread that cannot be read is a failed lookup, not a chat with no organization.
 * `sender`: the person whose stored settings the caller reads on THIS shard. When the thread is someone else's, their row lives on
 * their own shard and an absent one here says nothing about their choice, so a default must not fill it: only the locks apply.
 */
export const readThreadPolicy = async (
    context: Pick<QueryCtx, "db">,
    userId: string,
    threadId: Doc<"threads">["_id"] | undefined,
    startedIn: string | null | undefined,
    sender?: string,
): Promise<RunPolicy> => {
    let thread: Awaited<ReturnType<typeof context.db.get<"threads">>> | null = null;

    if (threadId) {
        try {
            thread = await context.db.get("threads", threadId);
        } catch {
            // A named chat that cannot be read has an organization nobody knows: the starting one is not put in its place.
            return { failed: true, kind: "unreadable", locked: new Set() };
        }
    }

    const policy = await readRunPolicy(context, thread?.userId ?? userId, policyOrganizationOf(thread, startedIn));

    return sender !== undefined && thread && thread.userId !== sender ? locksOnly(policy) : policy;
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

    // A lookup that failed outright cannot say there is no lock: nothing is taken from the person's own value on a guess.
    return policy.failed === true || policy.locked.has(key) ? SAFE_VALUE[key] : stored;
};

/**
 * What an organization's policy says about the models a run may use: nothing, the lists in force (`allowed`: model ids, `providers`:
 * the providers that may serve them; either or both), or that no model call may be made.
 */
export type ModelListState = { allowed?: ReadonlyArray<string>; kind: "list"; providers?: ReadonlyArray<string> } | { kind: "none" } | { kind: "refused" };

/**
 * The model locks of a run's policy. Fails closed, never open: a policy read that failed, and a stored document that no longer
 * parses and states no list that can be read from its text, refuse every model call of the organization's space; a document that
 * still states its lists keeps them in force.
 */
export const modelListOf = (policy: RunPolicy): ModelListState => {
    if (policy.kind === "none") {
        return { kind: "none" };
    }

    if (policy.kind === "unreadable" && policy.failed === true) {
        return { kind: "refused" };
    }

    const lists = policy.kind === "policy" ? { models: policy.policy.models?.allowed, providers: policy.policy.providers?.allowed } : policy;
    const allowed = lists.models && lists.models.length > 0 ? lists.models : undefined;
    const providers = lists.providers && lists.providers.length > 0 ? lists.providers : undefined;

    if (allowed || providers) {
        return { kind: "list", ...(allowed && { allowed }), ...(providers && { providers }) };
    }

    return policy.kind === "policy" ? { kind: "none" } : { kind: "refused" };
};

/** `readRunSetting` in the space of a thread (`policyOrganizationOf`): the thread's organization, else the one the run started in. */
export const readThreadSetting = async (
    context: Pick<QueryCtx, "db">,
    userId: string,
    threadId: Doc<"threads">["_id"],
    startedIn: string | null | undefined,
    key: ManagedSettingKey,
    stored: boolean | undefined,
): Promise<boolean | undefined> => runSetting(key, stored, await readThreadPolicy(context, userId, threadId, startedIn));

/** `runSetting` for a caller with a database and an organization: reads the policy only when there is an organization. */
export const readRunSetting = async (
    context: Pick<QueryCtx, "db">,
    userId: string,
    organizationId: string | null | undefined,
    key: ManagedSettingKey,
    stored: boolean | undefined,
): Promise<boolean | undefined> => runSetting(key, stored, await readRunPolicy(context, userId, organizationId));

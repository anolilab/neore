/**
 * The organization policy document: what an organization's owner may lock or cap for every member.
 *
 * Pure and dependency-free, so the backend (the authority on a write), the web app (the editor) and the `neore` CLI
 * (an offline check) read ONE parser. Nothing here touches a database, a clock or the network.
 *
 * `v.object` strips unknown keys, so a validator would accept a typo and drop it silently. The document therefore arrives
 * as raw JSON text and is checked here, key by key, and a write is refused unless every key is known. What is stored is
 * the canonical re-serialisation of the parsed result, so code that reads it back can assume a valid document.
 */
import { PROVIDER_KINDS } from "../models/types";

/** The longest model or provider id a list may hold; the backend pins it to `MAX_LENGTH.short`. */
export const MAX_POLICY_ENTRY_CHARS = 500;

/** The memory, knowledge and chat-search embedding model, Workers AI `bge-m3`. */
export const EMBEDDING_MODEL_ID = "bge-m3";

/** The reranker, Workers AI `bge-reranker-base`. */
export const RERANK_MODEL_ID = "bge-reranker-base";

/** The provider both models are served by, as the gateway's catalog names it. */
export const WORKERS_AI_PROVIDER = "cloudflare";

/** The provider that serves Claude models. */
export const CLAUDE_PROVIDER = "openrouter";

const compareStrings = (a: string, b: string): number => {
    if (a < b) {
        return -1;
    }

    return a > b ? 1 : 0;
};

export const POLICY_SCHEMA_VERSION = 1;

/** The policy is small by design; every write is also snapshotted into the audit history. */
export const MAX_POLICY_CHARS = 64_000;

export const MAX_ALLOWED_MODELS = 200;

export const MAX_ALLOWED_PROVIDERS = 100;

export const PERMISSION_CAPS = ["off", "ask", "auto"] as const;

export type PermissionCap = (typeof PERMISSION_CAPS)[number];

/** The broadest thread permission mode a member's chats may use (`maxThreadMode`). `full` is never offered: it is what the ceiling forbids. */
export const MAX_THREAD_MODES = ["supervised", "auto"] as const;

export type MaxThreadMode = (typeof MAX_THREAD_MODES)[number];

/** `off`: no analytics event and no crash report about a member's use leaves the apps or the backend. `on` says the same as leaving the key out. */
export const TELEMETRY_MODES = ["off", "on"] as const;

export type TelemetryMode = (typeof TELEMETRY_MODES)[number];

/**
 * Whether text that members typed in the organization's space and did not send may be kept on the server for their other devices.
 * `off` ends it for every member, whatever they chose; `on` equals leaving it out and never turns it on for anyone.
 */
export const UNSENT_TEXT_MODES = ["off", "on"] as const;

export type UnsentTextMode = (typeof UNSENT_TEXT_MODES)[number];

/**
 * The settings an owner may default or lock, and the type of each value. A key
 * is added here only together with the write path that enforces it.
 */
export const MANAGED_SETTINGS = {
    autoApproveLowRisk: "boolean",
    memoryEnabled: "boolean",
    resumeInterruptedRuns: "boolean",
    sensitiveTermsInMedia: "boolean",
    threadSummariesEnabled: "boolean",
} as const satisfies Record<string, "boolean">;

export type ManagedSettingKey = keyof typeof MANAGED_SETTINGS;

/**
 * Setting keys that were once managed and no longer are. A stored document may still carry one (an owner saved it while it
 * existed), and it must stay readable with every other restriction intact: the key is accepted, read as nothing and dropped
 * from the canonical text of the next save. Never rejected, so a retired key cannot turn a policy into an unreadable one.
 * `dailyBriefEnabled`: the daily brief is a personal choice, never an organization's.
 */
export const RETIRED_SETTINGS: ReadonlySet<string> = new Set(["dailyBriefEnabled"]);

export const isRetiredSetting = (key: string): boolean => RETIRED_SETTINGS.has(key);

/** The days an organization, or a person for their own chats, may keep archived chats before they are deleted for good. */
export const ARCHIVED_RETENTION_DAYS = [30, 90, 365] as const;

export type ArchivedRetentionDays = (typeof ARCHIVED_RETENTION_DAYS)[number];

export const isArchivedRetentionDays = (value: unknown): value is ArchivedRetentionDays => (ARCHIVED_RETENTION_DAYS as ReadonlyArray<unknown>).includes(value);

export type SettingPolicy = {
    /** `false`: a default members may change. `true`: a value they may not change. */
    locked: boolean;
    value: boolean;
};

export type OrganizationPolicy = {
    maxThreadMode?: MaxThreadMode;
    models?: { allowed: string[] };
    permissionCap?: PermissionCap;
    providers?: { allowed: string[] };
    /** Members' archived chats of this organization are deleted for good after this many days. Absent = never. */
    retention?: { archivedDays: ArchivedRetentionDays };
    schemaVersion: typeof POLICY_SCHEMA_VERSION;
    settings?: Record<string, SettingPolicy>;
    telemetry?: TelemetryMode;
    unsentText?: UnsentTextMode;
};

/** `ignoredSettings`: retired setting keys the document still carried (`RETIRED_SETTINGS`); they are not in `policy` and not in what is saved. */
export type PolicyParseResult = { error: string; ok: false } | { ignoredSettings?: string[]; ok: true; policy: OrganizationPolicy };

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
    "maxThreadMode",
    "models",
    "permissionCap",
    "providers",
    "retention",
    "schemaVersion",
    "settings",
    "telemetry",
    "unsentText",
]);
const ALLOW_LIST_KEYS: ReadonlySet<string> = new Set(["allowed"]);
const RETENTION_KEYS: ReadonlySet<string> = new Set(["archivedDays"]);
const SETTING_KEYS: ReadonlySet<string> = new Set(["locked", "value"]);

const fail = (error: string): PolicyParseResult => {
    return { error, ok: false };
};

// A parsed JSON object has whatever keys the document gave it; every key is checked against a list below.
// eslint-disable-next-line @typescript-eslint/no-restricted-types
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A key name from the document, shortened so an error never repeats a long string. */
const show = (key: string): string => JSON.stringify(key.length > 40 ? `${key.slice(0, 40)}…` : key);

const unknownKey = (keys: ReadonlyArray<string>, allowed: ReadonlySet<string>): string | undefined => keys.find((key) => !allowed.has(key));

export const isManagedSetting = (key: string): key is ManagedSettingKey => Object.hasOwn(MANAGED_SETTINGS, key);

/** The `{ allowed: [...] }` object of `models` or `providers`: the same strict rules for both. */
const parseAllowList = (value: unknown, key: "models" | "providers", noun: string, max: number): { error: string } | { list: { allowed: string[] } } => {
    if (!isRecord(value)) {
        return { error: `${key} must be an object` };
    }

    const stray = unknownKey(Object.keys(value), ALLOW_LIST_KEYS);

    if (stray !== undefined) {
        return { error: `${key} has an unknown key ${show(stray)}` };
    }

    const { allowed } = value;

    if (!Array.isArray(allowed)) {
        return { error: `${key}.allowed must be a list of ${noun} ids` };
    }

    if (allowed.length === 0) {
        return { error: `${key}.allowed must not be empty; leave out ${key} to lift the lock` };
    }

    if (allowed.length > max) {
        return { error: `${key}.allowed holds more than ${String(max)} ${noun} ids` };
    }

    const seen = new Set<string>();

    for (const entry of allowed) {
        if (typeof entry !== "string" || entry === "" || entry.trim() !== entry || entry.length > MAX_POLICY_ENTRY_CHARS) {
            return { error: `${key}.allowed must hold non-empty ${noun} ids without surrounding spaces` };
        }

        if (seen.has(entry)) {
            return { error: `${key}.allowed lists ${show(entry)} twice` };
        }

        seen.add(entry);
    }

    return { list: { allowed: [...allowed] as string[] } };
};

const parseSettings = (value: unknown): { error: string } | { ignored: string[]; settings: Record<string, SettingPolicy> } => {
    if (!isRecord(value)) {
        return { error: "settings must be an object" };
    }

    const settings: Record<string, SettingPolicy> = {};
    const ignored: string[] = [];

    for (const key of Object.keys(value).toSorted(compareStrings)) {
        // Whatever shape a retired entry has, it says nothing now: it must not make the rest of the document unreadable.
        if (isRetiredSetting(key)) {
            ignored.push(key);

            continue;
        }

        if (!isManagedSetting(key)) {
            return { error: `settings.${show(key)} is not a managed setting` };
        }

        const entry = value[key];

        if (!isRecord(entry)) {
            return { error: `settings.${key} must be an object` };
        }

        const stray = unknownKey(Object.keys(entry), SETTING_KEYS);

        if (stray !== undefined) {
            return { error: `settings.${key} has an unknown key ${show(stray)}` };
        }

        const { locked, value: settingValue } = entry;

        if (typeof locked !== "boolean") {
            return { error: `settings.${key}.locked must be true or false` };
        }

        if (typeof settingValue !== MANAGED_SETTINGS[key]) {
            return { error: `settings.${key}.value must be a ${MANAGED_SETTINGS[key]}` };
        }

        settings[key] = { locked, value: settingValue as boolean };
    }

    return { ignored, settings };
};

/** The `{ archivedDays }` object of `retention`: one of the known windows and nothing else. Leaving `retention` out is the only way to say "never". */
const parseRetention = (value: unknown): { error: string } | { retention: { archivedDays: ArchivedRetentionDays } } => {
    if (!isRecord(value)) {
        return { error: "retention must be an object" };
    }

    const stray = unknownKey(Object.keys(value), RETENTION_KEYS);

    if (stray !== undefined) {
        return { error: `retention has an unknown key ${show(stray)}` };
    }

    const { archivedDays } = value;

    return isArchivedRetentionDays(archivedDays)
        ? { retention: { archivedDays } }
        : { error: `retention.archivedDays must be one of ${ARCHIVED_RETENTION_DAYS.join(", ")}; leave out retention to delete nothing` };
};

/**
 * Whether any JSON object in `text` repeats a key. `JSON.parse` keeps only the
 * last of a repeated key, so every check on the parsed value would miss what the
 * earlier occurrences said.
 *
 * Only call this on text `JSON.parse` has accepted: it relies on the text being
 * well-formed. Guarantees, at any depth:
 *  - a key is a string token directly followed by `:`, so a string value or an
 *    array item that merely contains `"x":` is never read as one (the pattern
 *    consumes each string whole, escapes included);
 *  - keys are compared after decoding, so `"a"` and `"\u0061"` are one key;
 *  - each object has its own key set, so the same key in two objects is fine.
 */
const hasRepeatedKey = (text: string): boolean => {
    // One entry per open container: a key set for an object, `undefined` for an array.
    const open: (Set<string> | undefined)[] = [];
    let previous = "";

    for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[[\]{}:]/g)) {
        switch (token) {
            case ":": {
                const keys = open.at(-1);
                const key = JSON.parse(previous) as string;

                if (keys?.has(key)) {
                    return true;
                }

                keys?.add(key);
                break;
            }
            case "[": {
                open.push(undefined);
                break;
            }
            case "]":
            case "}": {
                open.pop();
                break;
            }
            case "{": {
                open.push(new Set());
                break;
            }
            default:
        }

        previous = token;
    }

    return false;
};

/** `JSON.parse` that also refuses a document repeating a key; the error never quotes the text. */
const readJson = (text: string): { error: string } | { value: unknown } => {
    let value: unknown;

    try {
        value = JSON.parse(text);
    } catch {
        return { error: "The policy is not valid JSON" };
    }

    return hasRepeatedKey(text) ? { error: "The policy repeats a key within one object" } : { value };
};

/** Parse and validate a policy document. Nothing is stored unless the result is `ok`. */
export const parseOrganizationPolicy = (text: string): PolicyParseResult => {
    if (text.length > MAX_POLICY_CHARS) {
        return fail(`The policy is larger than ${String(MAX_POLICY_CHARS)} characters`);
    }

    const json = readJson(text);

    if ("error" in json) {
        return fail(json.error);
    }

    const parsed = json.value;

    if (!isRecord(parsed)) {
        return fail("The policy must be a JSON object");
    }

    const stray = unknownKey(Object.keys(parsed), TOP_LEVEL_KEYS);

    if (stray !== undefined) {
        return fail(`The policy has an unknown key ${show(stray)}`);
    }

    if (!Object.hasOwn(parsed, "schemaVersion")) {
        return fail("schemaVersion is required");
    }

    if (parsed["schemaVersion"] !== POLICY_SCHEMA_VERSION) {
        return fail(`schemaVersion must be ${String(POLICY_SCHEMA_VERSION)}`);
    }

    const policy: OrganizationPolicy = { schemaVersion: POLICY_SCHEMA_VERSION };

    if (Object.hasOwn(parsed, "models")) {
        const models = parseAllowList(parsed["models"], "models", "model", MAX_ALLOWED_MODELS);

        if ("error" in models) {
            return fail(models.error);
        }

        policy.models = models.list;
    }

    if (Object.hasOwn(parsed, "providers")) {
        const providers = parseAllowList(parsed["providers"], "providers", "provider", MAX_ALLOWED_PROVIDERS);

        if ("error" in providers) {
            return fail(providers.error);
        }

        policy.providers = providers.list;
    }

    if (Object.hasOwn(parsed, "retention")) {
        const retention = parseRetention(parsed["retention"]);

        if ("error" in retention) {
            return fail(retention.error);
        }

        policy.retention = retention.retention;
    }

    let ignoredSettings: string[] = [];

    if (Object.hasOwn(parsed, "settings")) {
        const settings = parseSettings(parsed["settings"]);

        if ("error" in settings) {
            return fail(settings.error);
        }

        policy.settings = settings.settings;
        ignoredSettings = settings.ignored;
    }

    if (Object.hasOwn(parsed, "permissionCap")) {
        const cap = parsed["permissionCap"];

        if (typeof cap !== "string" || !(PERMISSION_CAPS as ReadonlyArray<string>).includes(cap)) {
            return fail(`permissionCap must be one of ${PERMISSION_CAPS.join(", ")}`);
        }

        policy.permissionCap = cap as PermissionCap;
    }

    if (Object.hasOwn(parsed, "maxThreadMode")) {
        const ceiling = parsed["maxThreadMode"];

        if (typeof ceiling !== "string" || !(MAX_THREAD_MODES as ReadonlyArray<string>).includes(ceiling)) {
            return fail(`maxThreadMode must be one of ${MAX_THREAD_MODES.join(", ")}`);
        }

        policy.maxThreadMode = ceiling as MaxThreadMode;
    }

    if (Object.hasOwn(parsed, "telemetry")) {
        const { telemetry } = parsed;

        if (typeof telemetry !== "string" || !(TELEMETRY_MODES as ReadonlyArray<string>).includes(telemetry)) {
            return fail(`telemetry must be one of ${TELEMETRY_MODES.join(", ")}`);
        }

        policy.telemetry = telemetry as TelemetryMode;
    }

    if (Object.hasOwn(parsed, "unsentText")) {
        const { unsentText } = parsed;

        if (typeof unsentText !== "string" || !(UNSENT_TEXT_MODES as ReadonlyArray<string>).includes(unsentText)) {
            return fail(`unsentText must be one of ${UNSENT_TEXT_MODES.join(", ")}`);
        }

        policy.unsentText = unsentText as UnsentTextMode;
    }

    return ignoredSettings.length > 0 ? { ignoredSettings, ok: true, policy } : { ok: true, policy };
};

/**
 * The provider ids a policy can name: every provider that serves a run (`external` is listed-only and serves none). Read when called,
 * not at import, so a test that replaces `@neore/ai/models` with a few exports still loads this module.
 */
export const policyProviderIds = (): ReadonlyArray<string> => PROVIDER_KINDS.filter((id) => id !== "external");

/**
 * `parseOrganizationPolicy` for a WRITE: also refuses a `providers.allowed` id no provider has. A list that names none would save and
 * then refuse every model call. Reads keep the lenient parser, so a stored document with an unknown id still reads and still fails
 * closed.
 */
export const parseOrganizationPolicyForSave = (text: string): PolicyParseResult => {
    const parsed = parseOrganizationPolicy(text);

    if (!parsed.ok) {
        return parsed;
    }

    const valid = policyProviderIds();
    const unknown = parsed.policy.providers?.allowed.filter((id) => !valid.includes(id));

    if (unknown === undefined || unknown.length === 0) {
        return parsed;
    }

    return fail(
        `providers.allowed names ${unknown.map((id) => show(id)).join(", ")}, which no provider has. Valid provider ids: ${valid.join(", ")}. Claude models are served through "openrouter".`,
    );
};

/** The text a valid policy is stored as. Key order is fixed by the parser, so equal policies store equal text. */
export const serializeOrganizationPolicy = (policy: OrganizationPolicy): string => JSON.stringify(policy);

/**
 * What a policy's lists leave out that search needs. Embeddings and rerank are held to both lists (`models.allowed` must name
 * the model's own id, `providers.allowed` must name its provider), and a refused model leaves the call to keyword search. None
 * of these makes a policy invalid: they are a warning before a save, and a line in an offline check.
 */
export type PolicyListWarning = "embedding-model-missing" | "rerank-model-missing" | "workers-ai-provider-missing";

export const policyListWarnings = (policy: Pick<OrganizationPolicy, "models" | "providers">): PolicyListWarning[] => {
    const warnings: PolicyListWarning[] = [];

    if (policy.models && !policy.models.allowed.includes(EMBEDDING_MODEL_ID)) {
        warnings.push("embedding-model-missing");
    }

    if (policy.models && !policy.models.allowed.includes(RERANK_MODEL_ID)) {
        warnings.push("rerank-model-missing");
    }

    if (policy.providers && !policy.providers.allowed.includes(WORKERS_AI_PROVIDER)) {
        warnings.push("workers-ai-provider-missing");
    }

    return warnings;
};

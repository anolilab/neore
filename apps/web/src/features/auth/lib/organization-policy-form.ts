import { isModelAllowed, isSelectableTextModel, MODEL_LOOKUP, MODEL_REGISTRY } from "@neore/ai/models";
import type { ManagedSettingKey, MaxThreadMode, OrganizationPolicy, PermissionCap, SettingPolicy } from "@neore/ai/organization-policy";
import {
    EMBEDDING_MODEL_ID,
    isManagedSetting,
    MANAGED_SETTINGS,
    POLICY_SCHEMA_VERSION,
    policyListWarnings,
    policyProviderIds,
    RERANK_MODEL_ID,
} from "@neore/ai/organization-policy";

/**
 * The organization policy screen's form, as plain data: the policy the server holds becomes a draft, the draft becomes a
 * policy to save. The server's parser stays the authority; this only builds what it will be asked to check.
 */

/** What an owner chooses for one managed setting. */
export type SettingChoice = "default-off" | "default-on" | "locked-off" | "locked-on" | "unmanaged";

export const SETTING_CHOICES: ReadonlyArray<SettingChoice> = ["unmanaged", "default-on", "default-off", "locked-on", "locked-off"];

export const MANAGED_SETTING_KEYS = Object.keys(MANAGED_SETTINGS) as ManagedSettingKey[];

export type PolicyDraft = {
    /** `""`: the policy sets no ceiling. */
    maxThreadMode: MaxThreadMode | "";
    modelsEnabled: boolean;
    /** One model id per line (a comma works too). */
    modelsText: string;
    /** `""`: the policy sets no cap. */
    permissionCap: PermissionCap | "";
    providers: string[];
    providersEnabled: boolean;
    settings: Record<string, SettingChoice>;
    /** `false`: members' own choice decides, whether the policy leaves the key out or says `on`. */
    telemetryOff: boolean;
};

const choiceOf = (entry: SettingPolicy | undefined): SettingChoice => {
    if (!entry) {
        return "unmanaged";
    }

    if (entry.locked) {
        return entry.value ? "locked-on" : "locked-off";
    }

    return entry.value ? "default-on" : "default-off";
};

const entryOf = (choice: SettingChoice): SettingPolicy | undefined => {
    switch (choice) {
        case "default-off": {
            return { locked: false, value: false };
        }
        case "default-on": {
            return { locked: false, value: true };
        }
        case "locked-off": {
            return { locked: true, value: false };
        }
        case "locked-on": {
            return { locked: true, value: true };
        }
        default: {
            return undefined;
        }
    }
};

const ID_SEPARATOR = /[\n,]/u;

/** The ids in a pasted or typed list: one per line or comma-separated, trimmed, blanks dropped, repeats kept once. */
export const parseIdList = (text: string): string[] => [
    ...new Set(
        text
            .split(ID_SEPARATOR)
            .map((entry) => entry.trim())
            .filter((entry) => entry !== ""),
    ),
];

export const policyToDraft = (policy: OrganizationPolicy | null | undefined): PolicyDraft => {
    return {
        maxThreadMode: policy?.maxThreadMode ?? "",
        modelsEnabled: policy?.models !== undefined,
        modelsText: (policy?.models?.allowed ?? []).join("\n"),
        permissionCap: policy?.permissionCap ?? "",
        providers: [...(policy?.providers?.allowed ?? [])],
        providersEnabled: policy?.providers !== undefined,
        settings: Object.fromEntries(MANAGED_SETTING_KEYS.map((key) => [key, choiceOf(policy?.settings?.[key])])),
        telemetryOff: policy?.telemetry === "off",
    };
};

/**
 * The policy a draft stands for, built on the policy it was loaded from: every key the form does not cover is carried over as it
 * was (`base` is spread first), and a setting the form shows keeps its entry unless the person changed the choice. A list left
 * switched off is left out, never saved empty (the parser refuses an empty list).
 */
export const draftToPolicy = (base: OrganizationPolicy | null | undefined, draft: PolicyDraft): OrganizationPolicy => {
    const baseSettings = base?.settings ?? {};
    const policy: OrganizationPolicy = { ...base, schemaVersion: POLICY_SCHEMA_VERSION };

    delete policy.maxThreadMode;
    delete policy.models;
    delete policy.permissionCap;
    delete policy.providers;
    delete policy.settings;

    if (draft.telemetryOff) {
        policy.telemetry = "off";
    } else if (policy.telemetry === "off") {
        delete policy.telemetry;
    }

    if (draft.modelsEnabled) {
        policy.models = { allowed: parseIdList(draft.modelsText) };
    }

    if (draft.providersEnabled) {
        policy.providers = { allowed: [...new Set(draft.providers)] };
    }

    if (draft.permissionCap !== "") {
        policy.permissionCap = draft.permissionCap;
    }

    if (draft.maxThreadMode !== "") {
        policy.maxThreadMode = draft.maxThreadMode;
    }

    // Entries the form shows follow the draft; any other entry of the stored policy is carried over as it was.
    const settings = Object.fromEntries([
        ...Object.entries(baseSettings).filter(([key]) => !isManagedSetting(key)),
        ...MANAGED_SETTING_KEYS.flatMap((key): [string, SettingPolicy][] => {
            const entry = entryOf(draft.settings[key] ?? "unmanaged");

            return entry ? [[key, entry]] : [];
        }),
    ]);

    if (Object.keys(settings).length > 0) {
        policy.settings = settings;
    }

    return policy;
};

/** The document text the server is asked to save. */
export const policyDocument = (policy: OrganizationPolicy): string => JSON.stringify(policy);

/** One text for equal policies, whatever order a loaded document has its keys in. */
const comparable = (policy: OrganizationPolicy): string => JSON.stringify(Object.entries(policy).toSorted(([a], [b]) => (a < b ? -1 : 1)));

/** Whether the draft, built on `base`, differs from the `stored` policy. The two are one unless a document was put into the form. */
export const isDraftDirty = (
    stored: OrganizationPolicy | null | undefined,
    draft: PolicyDraft,
    base: OrganizationPolicy | null | undefined = stored,
): boolean => comparable(draftToPolicy(base, draft)) !== comparable(draftToPolicy(stored, policyToDraft(stored)));

/** What the draft's lists leave out that search needs (`@neore/ai/organization-policy`). */
export const draftWarnings = (base: OrganizationPolicy | null | undefined, draft: PolicyDraft) => policyListWarnings(draftToPolicy(base, draft));

/** Every provider an owner can pick, plus any id the stored policy already lists, so a stale one can be seen and removed. */
export const providerOptions = (selected: ReadonlyArray<string>): string[] => [...new Set([...policyProviderIds(), ...selected])];

export interface ModelProblems {
    /** Nothing on the lists is a chat model from an allowed provider, so members could not chat. */
    noUsableChatModel: boolean;
    /** Ids on the model list that no model has (the two search models are not chat models and are not counted). */
    unknownModels: string[];
}

const SEARCH_MODEL_IDS: ReadonlySet<string> = new Set([EMBEDDING_MODEL_ID, RERANK_MODEL_ID]);

/**
 * What a policy's lists would leave members with, judged by the same filter a run applies (`isModelAllowed`) over the catalogue's
 * chat models. A list that is off (or empty, which the server refuses) restricts nothing.
 */
export const modelProblems = (policy: Pick<OrganizationPolicy, "models" | "providers">): ModelProblems => {
    const allowedModels = policy.models?.allowed ?? [];
    const allowedProviders = policy.providers?.allowed ?? [];

    if (allowedModels.length === 0 && allowedProviders.length === 0) {
        return { noUsableChatModel: false, unknownModels: [] };
    }

    const rules = { allowedModels, allowedProviders };

    return {
        noUsableChatModel: MODEL_REGISTRY.every(
            (model) => !(isSelectableTextModel(model) && isModelAllowed({ modelId: model.id, provider: model.provider }, rules)),
        ),
        unknownModels: allowedModels.filter((id) => !SEARCH_MODEL_IDS.has(id) && MODEL_LOOKUP.get(id) === undefined),
    };
};

export const draftModelProblems = (base: OrganizationPolicy | null | undefined, draft: PolicyDraft): ModelProblems => modelProblems(draftToPolicy(base, draft));

/** Whether a policy sets no limit at all: every model, provider and setting stays open to members. */
export const policyRestrictsNothing = (policy: OrganizationPolicy): boolean =>
    policy.models === undefined &&
    policy.providers === undefined &&
    policy.permissionCap === undefined &&
    policy.maxThreadMode === undefined &&
    Object.keys(policy.settings ?? {}).length === 0;

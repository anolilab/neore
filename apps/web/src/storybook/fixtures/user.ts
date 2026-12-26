import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";

import type { LunoraFixture } from "../lunora";
import { lunora, onStoryReset } from "../lunora";
import { getActivePersona, ORGANIZATION } from "../session";
import { toggleSkipped } from "@/features/onboarding/lib/setup-steps";

import { OWNER, ownedBy } from "./owner";

type Preferences = NonNullable<ReturnOf<typeof api.auth.functions.getAIUserPreferences>>;
type Settings = NonNullable<ReturnOf<typeof api.auth.functions.getUserSettings>>;

const CREATED = Date.UTC(2026, 0, 15);

/** `aiUserPreferences` for the signed-in persona; override any field. */
export const preferences = (overrides: Partial<Preferences> = {}): Preferences => {
    return {
        _creationTime: CREATED,
        _id: "prefs_storybook" as Preferences["_id"],
        // The model the mock threads run on, so a thread list row names a model only when it is another one.
        defaultModels: { textToText: "anthropic/claude-sonnet-4.5" },
        userId: OWNER,
        ...overrides,
    };
};

/** `userSettings` for the signed-in persona; override any field. */
export const settings = (overrides: Partial<Settings> = {}): Settings => {
    return {
        _creationTime: CREATED,
        _id: "settings_storybook" as Settings["_id"],
        // The welcome tour would cover every page story; its own stories set this to false.
        onboardingCompleted: true,
        userId: OWNER,
        ...overrides,
    } as Settings;
};

/**
 * What nearly every signed-in screen reads on mount: preferences, settings, the admin flag,
 * paid access and custom providers. The two settings rows are STATEFUL: a write merges its arguments into
 * the row the next read returns, so a toggle in a story stays toggled after the refetch.
 * Each call starts from fresh rows. Spread it first and add a story's own fixtures after,
 * which win.
 */
export const userFixtures = (
    options: {
        canRunPaidModels?: boolean;
        isAdmin?: boolean;
        isImpersonating?: boolean;
        preferences?: Partial<Preferences>;
        /** The rollouts the server says are on for the account (`useRelayFlags`); all off unless a story turns one on. */
        relayFlags?: Partial<ReturnOf<typeof api.devices.relay_flags.getRelayFlags>>;
        settings?: Partial<Settings>;
    } = {},
): LunoraFixture[] => {
    let preferencesRow: Preferences;
    let settingsRow: Settings;

    // Fresh rows for each story and for each visit to one, so a save in one story never shows in the next.
    const reset = () => {
        preferencesRow = preferences(options.preferences);
        settingsRow = settings(options.settings);
    };

    reset();
    onStoryReset(reset);

    return [
        lunora(api.auth.functions.getAIUserPreferences, () => ownedBy(preferencesRow)),
        lunora(api.auth.functions.getUserSettings, () => ownedBy(settingsRow)),
        // A deployment that takes no teammate messages: the settings page offers no wait for them.
        lunora(api.chat.teammate_steering.getTeammateSteeringEnabled, false),
        // No organization policy, in the space the persona is in: the settings switches show the stored values. An answer for another
        // space than the page's would keep them read-only.
        lunora(api.auth.organization_policy.getOrganizationPolicy, () => {
            return { organizationId: getActivePersona() === "org-member" ? ORGANIZATION.id : null, policy: null };
        }),
        lunora(api.auth.organization_policy.getTelemetryPolicy, () => {
            return { off: false, organizationId: getActivePersona() === "org-member" ? ORGANIZATION.id : null };
        }),
        // Unless a story says otherwise, these follow the persona.
        lunora(api.auth.admin.isCurrentUserAdmin, () => {
            return { isAdmin: options.isAdmin ?? getActivePersona() === "admin" };
        }),
        lunora(api.auth.admin.isImpersonating, () => {
            return { isImpersonating: options.isImpersonating ?? false };
        }),
        lunora(api.auth.functions.getPaidModelAccess, () => {
            return { canRunPaidModels: options.canRunPaidModels ?? !["free", "guest"].includes(getActivePersona()) };
        }),
        lunora(api.chat.custom_providers.listCustomProviders, []),
        lunora(api.devices.relay_flags.getRelayFlags, () => {
            return { agentSignInRelay: false, connectorSignInCard: false, ...options.relayFlags };
        }),
        lunora(api.auth.functions.updateAIUserPreferences, (patch) => {
            preferencesRow = { ...preferencesRow, ...(patch as Partial<Preferences>) };

            return { endedAllows: [] };
        }),
        lunora(api.auth.functions.updateUserSettings, (patch) => {
            settingsRow = { ...settingsRow, ...(patch as Partial<Settings>) };
        }),
        // Kept in the settings row the reads serve, so a skipped step stays skipped after the refetch that follows.
        lunora(api.auth.setup_steps.setSetupStepSkipped, ({ skipped, stepId }) => {
            settingsRow = { ...settingsRow, setupStepsSkipped: toggleSkipped(settingsRow.setupStepsSkipped, stepId, skipped) };

            return null;
        }),
    ];
};

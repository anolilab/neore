import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { Icon } from "@phosphor-icons/react";
import {
    ArchiveIcon,
    BookOpenIcon,
    BrainIcon,
    BuildingIcon,
    ChartBarIcon,
    ChatCircleIcon,
    CreditCardIcon,
    FunnelIcon,
    GearSixIcon,
    KeyboardIcon,
    KeyIcon,
    LaptopIcon,
    LightningIcon,
    LockIcon,
    PlugIcon,
    PlugsIcon,
    PulseIcon,
    RobotIcon,
    ShareNetworkIcon,
    ShieldCheckIcon,
    ShieldIcon,
    SparkleIcon,
    UserGearIcon,
    UserIcon,
    UsersIcon,
} from "@phosphor-icons/react";

export const SETTINGS_TABS = [
    "app-customization",
    "chat-personalization",
    "chat-knowledge",
    "chat-archived",
    "app-keyboard",
    "chat-default-models",
    "chat-models",
    "chat-agent",
    "chat-mcp",
    "chat-tools",
    "chat-sub-agent-roles",
    "chat-api-keys",
    "chat-system-prompts",
    "chat-model-filters",
    "chat-bots",
    "chat-triggers",
    "chat-devices",
    "chat-diagnostics",
    "chat-usage",
    "connectors",
    "connectors-messenger",
    "auth-account",
    "auth-security",
    "auth-api-keys",
    "auth-organizations",
    "auth-organization",
    "auth-billing",
    "auth-members",
    "auth-teams",
    "privacy",
    "privacy-shared",
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

export const isSettingsTab = (value: unknown): value is SettingsTab => (SETTINGS_TABS as ReadonlyArray<unknown>).includes(value);

/** What the signed-in session must offer for a tab to be listed. */
export type SettingsNavCondition = "activeOrganization" | "apiKey" | "diagnostics" | "organization";

export type SettingsNavFlags = Record<SettingsNavCondition, boolean>;

interface SettingsNavItemDefinition {
    icon: Icon;
    label: MessageDescriptor;
    requiresAuth?: boolean;
    tab: SettingsTab;
    when?: SettingsNavCondition;
}

interface SettingsNavGroupDefinition {
    items: ReadonlyArray<SettingsNavItemDefinition>;
    label: MessageDescriptor;
}

export interface SettingsNavItem {
    icon: Icon;
    label: string;
    requiresAuth?: boolean;
    tab: SettingsTab;
}

export interface SettingsNavGroup {
    items: SettingsNavItem[];
    label: string;
}

export const SETTINGS_NAVIGATION: ReadonlyArray<SettingsNavGroupDefinition> = [
    {
        items: [
            { icon: GearSixIcon, label: msg`Customization`, tab: "app-customization" },
            { icon: KeyboardIcon, label: msg`Keyboard Shortcuts`, tab: "app-keyboard" },
        ],
        label: msg`App`,
    },
    {
        items: [
            { icon: UserGearIcon, label: msg`Personalization`, tab: "chat-personalization" },
            { icon: SparkleIcon, label: msg`System Prompts`, requiresAuth: true, tab: "chat-system-prompts" },
            { icon: BookOpenIcon, label: msg`Knowledge Base`, requiresAuth: true, tab: "chat-knowledge" },
            { icon: ArchiveIcon, label: msg`Archived chats`, requiresAuth: true, tab: "chat-archived" },
            { icon: BrainIcon, label: msg`Default Models`, tab: "chat-default-models" },
            { icon: BrainIcon, label: msg`Models`, tab: "chat-models" },
            { icon: FunnelIcon, label: msg`Model Restrictions`, requiresAuth: true, tab: "chat-model-filters" },
            { icon: RobotIcon, label: msg`Agent`, requiresAuth: true, tab: "chat-agent" },
            { icon: SparkleIcon, label: msg`Bots`, requiresAuth: true, tab: "chat-bots" },
            { icon: LightningIcon, label: msg`Triggers`, requiresAuth: true, tab: "chat-triggers" },
            { icon: PlugsIcon, label: msg`MCP Servers`, requiresAuth: true, tab: "chat-mcp" },
            { icon: ShieldCheckIcon, label: msg`Tool Permissions`, requiresAuth: true, tab: "chat-tools" },
            { icon: UsersIcon, label: msg`Sub-agent roles`, requiresAuth: true, tab: "chat-sub-agent-roles" },
            { icon: KeyIcon, label: msg`API Keys`, requiresAuth: true, tab: "chat-api-keys" },
            { icon: LaptopIcon, label: msg`Devices`, requiresAuth: true, tab: "chat-devices" },
            { icon: PulseIcon, label: msg`Diagnostics`, requiresAuth: true, tab: "chat-diagnostics", when: "diagnostics" },
            { icon: ChartBarIcon, label: msg`Usage`, requiresAuth: true, tab: "chat-usage" },
        ],
        label: msg`Chat`,
    },
    {
        items: [
            { icon: PlugIcon, label: msg`Connectors`, requiresAuth: true, tab: "connectors" },
            { icon: ChatCircleIcon, label: msg`Messenger`, requiresAuth: true, tab: "connectors-messenger" },
        ],
        label: msg`Connectors`,
    },
    {
        items: [
            { icon: UserIcon, label: msg`Account`, tab: "auth-account" },
            { icon: ShieldIcon, label: msg`Security`, tab: "auth-security" },
            { icon: KeyIcon, label: msg`API Keys`, requiresAuth: true, tab: "auth-api-keys", when: "apiKey" },
            { icon: BuildingIcon, label: msg`Organizations`, requiresAuth: true, tab: "auth-organizations", when: "organization" },
            // Billing for everyone signed in: Pro is a per-user plan.
            { icon: CreditCardIcon, label: msg`Billing`, requiresAuth: true, tab: "auth-billing" },
            { icon: BuildingIcon, label: msg`Organization`, requiresAuth: true, tab: "auth-organization", when: "activeOrganization" },
            { icon: UsersIcon, label: msg`Members`, requiresAuth: true, tab: "auth-members", when: "activeOrganization" },
            { icon: UsersIcon, label: msg`Teams`, requiresAuth: true, tab: "auth-teams", when: "activeOrganization" },
        ],
        label: msg`Account`,
    },
    {
        items: [
            { icon: LockIcon, label: msg`Privacy & Data`, tab: "privacy" },
            { icon: ShareNetworkIcon, label: msg`Shared by you`, requiresAuth: true, tab: "privacy-shared" },
        ],
        label: msg`Privacy`,
    },
];

/** The navigation as the signed-in user sees it: tabs whose condition does not hold are left out, labels are translated. */
export const resolveSettingsNavigation = (flags: SettingsNavFlags, translate: (descriptor: MessageDescriptor) => string): SettingsNavGroup[] =>
    SETTINGS_NAVIGATION.map((group) => {
        return {
            items: group.items
                .filter((item) => !item.when || flags[item.when])
                .map(({ icon, label, requiresAuth, tab }) => {
                    return { icon, label: translate(label), requiresAuth, tab };
                }),
            label: translate(group.label),
        };
    });

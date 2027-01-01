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

    /**
     * Set on every tab of a page that has parts, the page's own tab included. The menu lists the page once, and the page shows a switch between
     * its parts, each under its short label.
     */
    part?: { label: MessageDescriptor; page: SettingsTab };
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
    /** The page the tab is on: the tab itself, unless it is a part of another page. The menu lists only pages. */
    page: SettingsTab;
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
            { icon: KeyboardIcon, label: msg`Keyboard shortcuts`, tab: "app-keyboard" },
        ],
        label: msg`App`,
    },
    {
        items: [
            { icon: UserGearIcon, label: msg`Personalization`, tab: "chat-personalization" },
            { icon: SparkleIcon, label: msg`System prompts`, requiresAuth: true, tab: "chat-system-prompts" },
            { icon: BookOpenIcon, label: msg`Knowledge base`, requiresAuth: true, tab: "chat-knowledge" },
            { icon: BrainIcon, label: msg`Models`, part: { label: msg`Your models`, page: "chat-models" }, tab: "chat-models" },
            { icon: BrainIcon, label: msg`Default models`, part: { label: msg`Defaults`, page: "chat-models" }, tab: "chat-default-models" },
            {
                icon: FunnelIcon,
                label: msg`Model restrictions`,
                part: { label: msg`Restrictions`, page: "chat-models" },
                requiresAuth: true,
                tab: "chat-model-filters",
            },
            { icon: ArchiveIcon, label: msg`Archived chats`, requiresAuth: true, tab: "chat-archived" },
        ],
        label: msg`Chat`,
    },
    {
        items: [
            { icon: RobotIcon, label: msg`Agent`, requiresAuth: true, tab: "chat-agent" },
            { icon: UsersIcon, label: msg`Sub-agent roles`, requiresAuth: true, tab: "chat-sub-agent-roles" },
            { icon: ShieldCheckIcon, label: msg`Tool permissions`, requiresAuth: true, tab: "chat-tools" },
            { icon: SparkleIcon, label: msg`Bots`, requiresAuth: true, tab: "chat-bots" },
            { icon: LightningIcon, label: msg`Triggers`, requiresAuth: true, tab: "chat-triggers" },
        ],
        label: msg`Agents`,
    },
    {
        items: [
            { icon: PlugIcon, label: msg`Connectors`, requiresAuth: true, tab: "connectors" },
            { icon: ChatCircleIcon, label: msg`Messenger`, requiresAuth: true, tab: "connectors-messenger" },
            { icon: PlugsIcon, label: msg`MCP servers`, requiresAuth: true, tab: "chat-mcp" },
            // The keys to the makers of models and tools; `auth-api-keys` are the keys to Neore.
            { icon: KeyIcon, label: msg`Provider keys`, requiresAuth: true, tab: "chat-api-keys" },
            { icon: LaptopIcon, label: msg`Devices`, requiresAuth: true, tab: "chat-devices" },
            { icon: PulseIcon, label: msg`Diagnostics`, requiresAuth: true, tab: "chat-diagnostics", when: "diagnostics" },
        ],
        label: msg`Connections`,
    },
    {
        items: [
            { icon: UserIcon, label: msg`Account`, tab: "auth-account" },
            { icon: ShieldIcon, label: msg`Security`, tab: "auth-security" },
            { icon: ChartBarIcon, label: msg`Usage`, requiresAuth: true, tab: "chat-usage" },
            // Billing for everyone signed in: Pro is a per-user plan.
            { icon: CreditCardIcon, label: msg`Billing`, requiresAuth: true, tab: "auth-billing" },
            { icon: KeyIcon, label: msg`API keys`, requiresAuth: true, tab: "auth-api-keys", when: "apiKey" },
            { icon: BuildingIcon, label: msg`Organizations`, requiresAuth: true, tab: "auth-organizations", when: "organization" },
            { icon: BuildingIcon, label: msg`Organization`, requiresAuth: true, tab: "auth-organization", when: "activeOrganization" },
            { icon: UsersIcon, label: msg`Members`, requiresAuth: true, tab: "auth-members", when: "activeOrganization" },
            { icon: UsersIcon, label: msg`Teams`, requiresAuth: true, tab: "auth-teams", when: "activeOrganization" },
        ],
        label: msg`Account`,
    },
    {
        items: [
            { icon: LockIcon, label: msg`Privacy & data`, tab: "privacy" },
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
                .map(({ icon, label, part, requiresAuth, tab }) => {
                    return { icon, label: translate(label), page: part?.page ?? tab, requiresAuth, tab };
                }),
            label: translate(group.label),
        };
    });

const NAVIGATION_ITEMS = SETTINGS_NAVIGATION.flatMap((group) => group.items);

/** A tab's label, also for a tab the navigation hides from this user. */
export const labelOfTab = (tab: SettingsTab): MessageDescriptor | undefined => NAVIGATION_ITEMS.find((item) => item.tab === tab)?.label;

/** The page a tab is on: itself, or the page it is a part of. */
export const pageOfTab = (tab: SettingsTab): SettingsTab => NAVIGATION_ITEMS.find((item) => item.tab === tab)?.part?.page ?? tab;

/** The parts of a page, in menu order; empty for a page that has none. */
export const partsOfPage = (page: SettingsTab): { label: MessageDescriptor; tab: SettingsTab }[] =>
    NAVIGATION_ITEMS.flatMap(({ part, tab }) => (part?.page === page ? [{ label: part.label, tab }] : []));

"use client";

import { useMemo } from "react";

import type { ContrastId, DarkStyleId } from "@/features/appearance/lib/display-preferences";
import {
    DEFAULT_CHAT_WIDTH,
    DEFAULT_CONTRAST,
    DEFAULT_DARK_STYLE,
    DEFAULT_DENSITY,
    DEFAULT_MAIN_FONT,
    isChatWidthId,
    isContrastId,
    isDarkStyleId,
    isDensityId,
    isMainFontId,
} from "@/features/appearance/lib/display-preferences";
import type { ExplicitAppearance } from "@/features/appearance/lib/native-appearance";
import { SYSTEM_ACCENT } from "@/features/appearance/lib/native-appearance";
import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useUpdateUserSettings, useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { readChatOpenPlace } from "@/features/chat/split/chat-open-place";

import type { AppearanceSettings, KeyboardShortcuts, LayoutState, SidebarStateValue, UserPreferences } from "../stores/ui-state-store";
import { acceptsSuggestionWithTab, useUIStateStore } from "../stores/ui-state-store";

/**
 * The argument shape `updateUserSettings` actually accepts, taken from the
 * mutation instead of from `Partial<Doc<"userSettings">>`.
 *
 * The doc type is wider in both directions and neither gap is harmless: it
 * carries `_id` / `_creationTime` / `userId`, which the handler derives from the
 * caller's identity and the validator now rejects, and it widens every
 * `textEnum` column to `string` — so `sendBehavior: "whatever"` typechecked here and
 * failed at the boundary. Deriving it from `mutateAsync` keeps the two in step
 * by construction.
 */
type UserSettingsUpdate = Parameters<ReturnType<typeof useUpdateUserSettings>["mutateAsync"]>[0];

type SidebarsHookReturn = {
    resetSidebarStates: () => void;
    setSidebarStates: (states: Record<string, SidebarStateValue>) => void;
    sidebars: Record<string, SidebarStateValue>;
    toggleSidebar: (sidebarName: string) => void;
};

type SidebarHookReturn = {
    isMobileOpen: boolean;
    isOpen: boolean;
    setState: (state: Partial<SidebarStateValue>) => void;
    toggle: () => void;
};

type AppearanceSettingsHookReturn = AppearanceSettings & {
    resetAppearance: () => void;
    setAccentColor: (accentColor: AppearanceSettings["accentColor"]) => void;
    setCapLongCodeBlocks: (capLongCodeBlocks: boolean) => void;
    setChatWidth: (chatWidth: AppearanceSettings["chatWidth"]) => void;
    setCodeHighlightTheme: (codeHighlightTheme: AppearanceSettings["codeHighlightTheme"]) => void;
    setCodeLineNumbers: (codeLineNumbers: boolean) => void;
    setContrast: (contrast: ContrastId) => void;
    setDarkStyle: (darkStyle: DarkStyleId) => void;
    setDensity: (density: AppearanceSettings["density"]) => void;
    setMainFont: (mainFont: AppearanceSettings["mainFont"]) => void;
    setMermaidTheme: (mermaidTheme: AppearanceSettings["mermaidTheme"]) => void;
};

type ModalHookReturn = {
    close: () => void;
    data?: unknown;
    isOpen: boolean;
    open: (data?: unknown) => void;
    toggle: (data?: unknown) => void;
};

type ModalsHookReturn = {
    closeAllModals: () => void;
    closeModal: (modalName: string) => void;
    modals: Record<string, { data?: unknown; isOpen: boolean }>;
    openModal: (modalName: string, data?: unknown) => void;
    setModalState: (modalName: string, state: Partial<{ data?: unknown; isOpen: boolean }>) => void;
};

type LayoutStateHookReturn = LayoutState & {
    resetLayout: () => void;
    setDirection: (direction: LayoutState["direction"]) => void;
    setFontSize: (fontSize: LayoutState["fontSize"]) => void;
    setLayoutState: (layout: Partial<LayoutState>) => void;
    setShowAvatars: (showAvatars: boolean) => void;
    setShowTimestamps: (showTimestamps: boolean) => void;
};

type UserPreferencesHookReturn = UserPreferences & {
    resetUserPreferences: () => void;
    setHidePersonalInfo: (hidePersonalInfo: boolean) => void;
    setLastChatId: (lastChatId?: string) => void;
    /** Settles once the server has it and the settings were read again, or once it could not be saved. */
    setOnboardingCompleted: (onboardingCompleted: boolean) => Promise<void>;
    setScrollingPanes: (scrollingPanes: boolean) => void;
    setSendBehavior: (sendBehavior: UserPreferences["sendBehavior"]) => void;
    setShowTimestamps: (showTimestamps: boolean) => void;
    setSoundEffects: (soundEffects: boolean) => void;
    setSplitViewEnabled: (splitViewEnabled: boolean) => void;
    setTemporaryChatRetentionHours: (hours: number) => void;
    setUserPreferences: (preferences: Partial<UserPreferences>) => void;
    temporaryChatRetentionHours: number;
};

type KeyboardShortcutsHookReturn = {
    keyboardShortcuts: KeyboardShortcuts;
    resetKeyboardShortcuts: () => void;
    setAudioRecord: (shortcut: string) => void;
    setEscape: (shortcut: string) => void;
    setHelp: (shortcut: string) => void;
    setKeyboardShortcuts: (shortcuts: Partial<KeyboardShortcuts>) => void;
    setNewChat: (shortcut: string) => void;
    setNewTemporaryChat: (shortcut: string) => void;
    setShortcut: (key: keyof KeyboardShortcuts, shortcut: string) => void;
    setSidebarLeft: (shortcut: string) => void;
    setSidebarRight: (shortcut: string) => void;
};

export function useSidebarState(): SidebarsHookReturn;
export function useSidebarState(sidebarName: string): SidebarHookReturn;
export function useSidebarState(sidebarName?: string): SidebarsHookReturn | SidebarHookReturn {
    // Use granular selectors to avoid subscribing to entire store
    const sidebars = useUIStateStore((state) => state.sidebars);
    const resetSidebarStates = useUIStateStore((state) => state.resetSidebarStates);
    const setSidebarStates = useUIStateStore((state) => state.setSidebarStates);
    const toggleSidebar = useUIStateStore((state) => state.toggleSidebar);

    if (sidebarName) {
        const sidebarState = sidebars[sidebarName] || { isMobileOpen: false, isOpen: false };

        return {
            ...sidebarState,
            setState: (state: Partial<SidebarStateValue>) => setSidebarStates({ [sidebarName]: { ...sidebarState, ...state } }),
            toggle: () => toggleSidebar(sidebarName),
        };
    }

    return {
        resetSidebarStates,
        setSidebarStates,
        sidebars,
        toggleSidebar,
    };
}

/**
 * Accent colour / code-highlight / Mermaid theme. The store (localStorage) is
 * what paints — the accent boot script reads it before hydration — and each
 * change is also written to `userSettings` so it follows the account to other
 * devices (`AppearanceSync` applies the stored row back).
 */
export const useAppearanceSettings = (): AppearanceSettingsHookReturn => {
    const appearance = useUIStateStore((state) => state.appearance);
    const resetAppearance = useUIStateStore((state) => state.resetAppearance);
    const setAppearance = useUIStateStore((state) => state.setAppearance);
    const { data: sessionData } = useAuthSession();
    const userId = sessionData?.user?.id;
    const updateUserSettingsMutation = useUpdateUserSettings();

    const update = (changes: Omit<Partial<AppearanceSettings>, "darkStyle" | "explicit">, explicit?: keyof ExplicitAppearance) => {
        // `explicit` is local bookkeeping: it marks a value the user picked, so the desktop shell's defaults step aside.
        // The store merges the mark into its latest state, so a second choice before a re-render keeps the first one's.
        setAppearance(explicit === undefined ? changes : { ...changes, explicit: { [explicit]: true } });

        // `system` is a per-device choice the server's validator does not know.
        const { accentColor, ...synced } = changes;
        const serverChanges = accentColor === undefined || accentColor === SYSTEM_ACCENT ? synced : { ...synced, accentColor };

        if (userId && Object.keys(serverChanges).length > 0) {
            // Local state already changed; a failed save only loses the cross-device copy.
            updateUserSettingsMutation.mutate(serverChanges);
        }
    };

    return {
        ...appearance,
        // Persisted state from before density, chat width and font existed has none of these keys (zustand merges shallowly), so read them through the guards.
        chatWidth: isChatWidthId(appearance.chatWidth) ? appearance.chatWidth : DEFAULT_CHAT_WIDTH,
        contrast: isContrastId(appearance.contrast) ? appearance.contrast : DEFAULT_CONTRAST,
        darkStyle: isDarkStyleId(appearance.darkStyle) ? appearance.darkStyle : DEFAULT_DARK_STYLE,
        density: isDensityId(appearance.density) ? appearance.density : DEFAULT_DENSITY,
        mainFont: isMainFontId(appearance.mainFont) ? appearance.mainFont : DEFAULT_MAIN_FONT,
        resetAppearance,
        setAccentColor: (accentColor: AppearanceSettings["accentColor"]) => update({ accentColor }, "accentColor"),
        setCapLongCodeBlocks: (capLongCodeBlocks: boolean) => update({ capLongCodeBlocks }),
        setChatWidth: (chatWidth: AppearanceSettings["chatWidth"]) => update({ chatWidth }),
        setCodeHighlightTheme: (codeHighlightTheme: AppearanceSettings["codeHighlightTheme"]) => update({ codeHighlightTheme }),
        setCodeLineNumbers: (codeLineNumbers: boolean) => update({ codeLineNumbers }),
        setContrast: (contrast: ContrastId) => update({ contrast }),
        // This device's screen decides it: kept here, never written to the account.
        setDarkStyle: (darkStyle: DarkStyleId) => setAppearance({ darkStyle }),
        setDensity: (density: AppearanceSettings["density"]) => update({ density }),
        setMainFont: (mainFont: AppearanceSettings["mainFont"]) => update({ mainFont }, "mainFont"),
        setMermaidTheme: (mermaidTheme: AppearanceSettings["mermaidTheme"]) => update({ mermaidTheme }),
    };
};

export function useModalState(): ModalsHookReturn;
export function useModalState(modalName: string): ModalHookReturn;
export function useModalState(modalName?: string): ModalHookReturn | ModalsHookReturn {
    // Use granular selectors to avoid subscribing to entire store
    const modals = useUIStateStore((state) => state.modals);
    const closeAllModals = useUIStateStore((state) => state.closeAllModals);
    const closeModal = useUIStateStore((state) => state.closeModal);
    const openModal = useUIStateStore((state) => state.openModal);
    const setModalState = useUIStateStore((state) => state.setModalState);

    if (modalName) {
        const modalState = modals[modalName] || { isOpen: false };

        return {
            ...modalState,
            close: () => closeModal(modalName),
            open: (data?: unknown) => openModal(modalName, data),
            toggle: (data?: unknown) => {
                if (modalState.isOpen) {
                    closeModal(modalName);
                } else {
                    openModal(modalName, data);
                }
            },
        };
    }

    return {
        closeAllModals,
        closeModal,
        modals,
        openModal,
        setModalState,
    };
}

export const useLayoutState = (): LayoutStateHookReturn => {
    // Use granular selectors to avoid subscribing to entire store
    const layout = useUIStateStore((state) => state.layout);
    const resetLayout = useUIStateStore((state) => state.resetLayout);
    const setLayoutState = useUIStateStore((state) => state.setLayoutState);

    return {
        ...layout,
        resetLayout,
        setDirection: (direction: LayoutState["direction"]) => setLayoutState({ direction }),
        setFontSize: (fontSize: LayoutState["fontSize"]) => setLayoutState({ fontSize }),
        setLayoutState,
        setShowAvatars: (showAvatars: boolean) => setLayoutState({ showAvatars }),
        setShowTimestamps: (showTimestamps: boolean) => setLayoutState({ showTimestamps }),
    };
};

const SEND_BEHAVIORS = new Set<UserPreferences["sendBehavior"]>(["button", "enter", "modEnter", "shiftEnter"]);

const isSendBehavior = (value: unknown): value is UserPreferences["sendBehavior"] => SEND_BEHAVIORS.has(value as UserPreferences["sendBehavior"]);

export const useUserPreferences = (): UserPreferencesHookReturn => {
    // Use granular selectors to avoid subscribing to entire store
    const uiPreferences = useUIStateStore((state) => state.preferences);
    const resetUserPreferences = useUIStateStore((state) => state.resetUserPreferences);
    const setUserPreferencesAction = useUIStateStore((state) => state.setUserPreferences);

    const { data: sessionData } = useAuthSession();
    const userId = sessionData?.user?.id;
    const { data: userSettings } = useUserSettings();
    const updateUserSettingsMutation = useUpdateUserSettings();

    // Merge Lunora-backed settings with UI state defaults
    const preferences = useMemo<UserPreferences>(() => {
        // The `userSettings.sendBehavior` column is a plain string server-side, so the
        // stored value is narrowed here rather than trusted; anything unrecognised falls
        // back to the UI-state default.
        const storedSendBehavior = userSettings?.sendBehavior;

        return {
            // Client-side preferences (from UI state)
            // Lunora-backed preferences (from userSettings query, fallback to UI state defaults)
            acceptSuggestionWithTab: acceptsSuggestionWithTab(uiPreferences),
            hidePersonalInfo: userSettings?.hidePersonalInfo ?? uiPreferences.hidePersonalInfo,
            lastChatId: userSettings?.lastChatId ?? uiPreferences.lastChatId,
            onboardingCompleted: userSettings?.onboardingCompleted ?? uiPreferences.onboardingCompleted,
            scrollingPanes: uiPreferences.scrollingPanes === true,
            sendBehavior: isSendBehavior(storedSendBehavior) ? storedSendBehavior : uiPreferences.sendBehavior,
            showTimestamps: uiPreferences.showTimestamps,
            soundEffects: uiPreferences.soundEffects,
            splitViewEnabled: uiPreferences.splitViewEnabled === true,
            subAgentOpenPlace: readChatOpenPlace(uiPreferences.subAgentOpenPlace),
        };
    }, [uiPreferences, userSettings]);

    // Helper to update userSettings via Lunora mutation
    const updateUserSettings = async (updates: UserSettingsUpdate) => {
        if (!userId) {
            return;
        }

        // Update via Lunora mutation (with optimistic updates)
        // userId is automatically set by the mutation handler
        try {
            await updateUserSettingsMutation.mutateAsync(updates);
        } catch {
            // The mutation rolled the setting back: the stored one is what the page shows.
            return;
        }

        // Also update UI state for immediate feedback
        setUserPreferencesAction(updates as Partial<UserPreferences>);
    };

    return {
        ...preferences,
        resetUserPreferences,
        // Client-side preferences (only update UI state)
        // Lunora-based preferences (update both collection and UI state)
        setHidePersonalInfo: (hidePersonalInfo: boolean) => {
            void updateUserSettings({ hidePersonalInfo });
        },
        setLastChatId: (lastChatId?: string) => {
            void updateUserSettings({ lastChatId });
        },
        setOnboardingCompleted: async (onboardingCompleted: boolean) => {
            await updateUserSettings({ onboardingCompleted });
        },
        setScrollingPanes: (scrollingPanes: boolean) => setUserPreferencesAction({ scrollingPanes }),
        setSendBehavior: (sendBehavior: UserPreferences["sendBehavior"]) => {
            void updateUserSettings({ sendBehavior });
        },
        setShowTimestamps: (showTimestamps: boolean) => setUserPreferencesAction({ showTimestamps }),
        setSoundEffects: (soundEffects: boolean) => setUserPreferencesAction({ soundEffects }),
        setSplitViewEnabled: (splitViewEnabled: boolean) => setUserPreferencesAction({ splitViewEnabled }),
        setTemporaryChatRetentionHours: (hours: number) => {
            void updateUserSettings({ temporaryChatRetentionHours: hours });
        },
        setUserPreferences: (prefs: Partial<UserPreferences>) => {
            // Split into client-side and Lunora-backed
            const clientSide: Partial<UserPreferences> = {};
            const serverBacked: UserSettingsUpdate = {};

            if ("acceptSuggestionWithTab" in prefs) {
                clientSide.acceptSuggestionWithTab = prefs.acceptSuggestionWithTab;
            }

            if ("openAtLastMessage" in prefs) {
                clientSide.openAtLastMessage = prefs.openAtLastMessage;
            }

            if ("selectionToolbar" in prefs) {
                clientSide.selectionToolbar = prefs.selectionToolbar;
            }

            if ("showTimestamps" in prefs) {
                clientSide.showTimestamps = prefs.showTimestamps;
            }

            if ("sidePanelSize" in prefs) {
                clientSide.sidePanelSize = prefs.sidePanelSize;
            }

            if ("soundEffects" in prefs) {
                clientSide.soundEffects = prefs.soundEffects;
            }

            if ("scrollingPanes" in prefs) {
                clientSide.scrollingPanes = prefs.scrollingPanes;
            }

            if ("splitViewEnabled" in prefs) {
                clientSide.splitViewEnabled = prefs.splitViewEnabled;
            }

            if ("subAgentOpenPlace" in prefs) {
                clientSide.subAgentOpenPlace = prefs.subAgentOpenPlace;
            }

            if ("hidePersonalInfo" in prefs) {
                serverBacked.hidePersonalInfo = prefs.hidePersonalInfo;
            }

            if ("lastChatId" in prefs) {
                serverBacked.lastChatId = prefs.lastChatId;
            }

            if ("onboardingCompleted" in prefs) {
                serverBacked.onboardingCompleted = prefs.onboardingCompleted;
            }

            if ("sendBehavior" in prefs) {
                serverBacked.sendBehavior = prefs.sendBehavior;
            }

            if (Object.keys(clientSide).length > 0) {
                setUserPreferencesAction(clientSide);
            }

            if (Object.keys(serverBacked).length > 0) {
                void updateUserSettings(serverBacked);
            }
        },
        temporaryChatRetentionHours: userSettings?.temporaryChatRetentionHours ?? 24,
    };
};

export const useKeyboardShortcuts = (): KeyboardShortcutsHookReturn => {
    // Use granular selectors to avoid subscribing to entire store
    const keyboardShortcuts = useUIStateStore((state) => state.keyboardShortcuts);
    const resetKeyboardShortcuts = useUIStateStore((state) => state.resetKeyboardShortcuts);
    const setKeyboardShortcuts = useUIStateStore((state) => state.setKeyboardShortcuts);

    return {
        keyboardShortcuts,
        resetKeyboardShortcuts,
        setAudioRecord: (shortcut: string) => setKeyboardShortcuts({ audioRecord: shortcut }),
        setEscape: (shortcut: string) => setKeyboardShortcuts({ escape: shortcut }),
        setHelp: (shortcut: string) => setKeyboardShortcuts({ help: shortcut }),
        setKeyboardShortcuts,
        setNewChat: (shortcut: string) => setKeyboardShortcuts({ newChat: shortcut }),
        setNewTemporaryChat: (shortcut: string) => setKeyboardShortcuts({ newTemporaryChat: shortcut }),
        setShortcut: (key: keyof KeyboardShortcuts, shortcut: string) => setKeyboardShortcuts({ [key]: shortcut }),
        // Specific shortcut setters
        setSidebarLeft: (shortcut: string) => setKeyboardShortcuts({ sidebarLeft: shortcut }),
        setSidebarRight: (shortcut: string) => setKeyboardShortcuts({ sidebarRight: shortcut }),
    };
};

export const useUIStateReady = (): boolean =>
    // Zustand stores are always ready (no loading state)
    true;

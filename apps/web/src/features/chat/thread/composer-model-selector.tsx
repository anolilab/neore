"use client";

import { useLingui } from "@lingui/react/macro";
import { ANONYMOUS_FREE_MODEL } from "@neore/ai/constants";
import { enabledModelOf, resolveRetiredModelId } from "@neore/ai/models";
import { useUnlockProof } from "@neore/client-runtime";
import { Switch } from "@neore/ui/components/switch";
import cn from "@neore/ui/utils/cn";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useId } from "react";

import { ModelPickerButton } from "@/components/model-picker";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useChatIsRunning, useChatThread } from "@/features/chat/core/context/chat-context";
import { MIN_COMPARISON_MODELS, useModelStore } from "@/features/chat/core/stores/model-store";
import AgentSwitchConfirmDialog from "@/features/chat/model-settings/agent-switch-confirm-dialog";
import useModelCombobox from "@/features/chat/model-settings/use-model-combobox";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

/**
 * No box of its own until the context meter stands in the tray (`data-tray-meter`). Then the model's name gives room first: the
 * row counts the control as 4.5rem (or its own width, when shorter) when it breaks lines, and it takes what is left over up to
 * its full width before anything else.
 */
const MODEL_SLOT =
    "contents group-has-data-[tray-meter]/strip:flex group-has-data-[tray-meter]/strip:max-w-max group-has-data-[tray-meter]/strip:min-w-0 group-has-data-[tray-meter]/strip:grow-[9999] group-has-data-[tray-meter]/strip:basis-18";

interface ComposerModelSelectorProps {
    className?: string;
    composerModel: ComposerModel;
}

/**
 * Whether the open thread is a bot's: it always runs on the bot's model (the server enforces it), so the picker is locked.
 * Lock while the bot exists: a deleted bot leaves its chats behind, as plain chats. The bot list is read
 * only for a bot thread, and a bot thread stays locked until that list has loaded.
 */
export const useBotThread = () => {
    const { thread } = useChatThread();
    const botId = thread?.botId ?? null;
    const crpc = useCRPC();
    const { data: bots = [], isSuccess: botsLoaded } = useQuery({
        ...crpc.bots.functions.listBots.queryOptions({}, { live: false }),
        enabled: typeof botId === "string" && botId.length > 0,
    });
    const liveBot = bots.find((bot) => bot._id === botId);
    const isBotThread = typeof botId === "string" && (!botsLoaded || liveBot !== undefined);

    return { botId, isBotThread, liveBot };
};

/**
 * The composer's model: the pick, and whether Neore may pick for each message (Auto). The picker and the Auto row of the More menu
 * are two controls of one state, so the composer reads it once and hands it to both: a pick and a toggle keep their order.
 */
export const useComposerModel = () => {
    const { model, thread, threadId } = useChatThread();
    const combobox = useModelCombobox({ threadId });
    const { thread: loadedThread } = combobox;
    const { isAnonymous } = useIsAnonymous();
    const { botId } = useBotThread();
    const crpc = useCRPC();
    const storeNewThreadMode = useModelStore((state) => state.newThreadMode);
    const storeThreadMode = useModelStore((state) => state.threadModes.get(threadId || ""));
    const currentMode = threadId ? (storeThreadMode ?? "text") : storeNewThreadMode;
    const comparisonMode = useModelStore((state) => state.comparisonMode);

    // Auto routes plain hosted text threads: a bot, a coding agent, a switched thread (its path decides the agent), a
    // custom endpoint, a media mode and a comparison each name their own model.
    // Auto routes only the owner's own sends (`shouldRouteAuto`), so only the owner is offered the switch.
    const unlockProof = useUnlockProof(threadId);
    const { data: access } = useQuery(crpc.chat.sharing.getThreadAccess.queryOptions(threadId ? { threadId: threadId as never, unlockProof } : skipToken));
    const canRouteAuto =
        (!threadId || (access?.isOwner === true && loadedThread !== undefined && loadedThread !== null)) &&
        !loadedThread?.groupChat &&
        !isAnonymous &&
        typeof botId !== "string" &&
        !comparisonMode &&
        currentMode === "text" &&
        thread?.runner !== "host" &&
        !thread?.activeAgent &&
        enabledModelOf(model, { mode: "text" }) !== undefined;

    return { ...combobox, canRouteAuto };
};

type ComposerModel = ReturnType<typeof useComposerModel>;

/** The Auto switch, a row of the composer's More menu. Nothing where Auto does not apply. */
export const ComposerAutoModel: FC<{ state: ComposerModel }> = ({ state }) => {
    const { t } = useLingui();
    const { threadId } = useChatThread();
    const { autoModel, autoModelPending, canRouteAuto, setAutoModel } = state;
    const isRunning = useChatIsRunning();
    const autoLabelId = useId();

    if (!canRouteAuto) {
        return null;
    }

    return (
        <div aria-labelledby={autoLabelId} className="flex min-h-8 items-center justify-between gap-3 px-2.5 max-sm:min-h-11" role="group">
            <span className="text-muted-foreground text-xs" id={autoLabelId}>{t`Auto model`}</span>
            <Switch
                aria-labelledby={autoLabelId}
                // The switch is 14px tall; its hit area (an `after:` box) is a 44px square centred on the track on a phone, filling the 44px box the group reserves.
                checked={autoModel}
                className="max-sm:after:inset-auto max-sm:after:top-1/2 max-sm:after:left-1/2 max-sm:after:size-11 max-sm:after:-translate-1/2"
                disabled={(Boolean(threadId) && isRunning) || autoModelPending}
                onCheckedChange={(checked) => {
                    setAutoModel(checked).catch((error: unknown) => {
                        showError(error instanceof Error ? error : t`Could not change Auto. Please try again.`);
                    });
                }}
                size="sm"
            />
        </div>
    );
};

const ComposerModelSelector: FC<ComposerModelSelectorProps> = ({ className, composerModel }) => {
    const { t } = useLingui();
    const { model, threadId } = useChatThread();
    const { autoModel, cancelSwitch, canRouteAuto, changeModel, confirmSwitch, pendingSwitch } = composerModel;
    const { isAnonymous } = useIsAnonymous();
    // A switch is refused while a reply streams, so the picker waits for it (`chat.agent_switch`).
    const isRunning = useChatIsRunning();

    const { isBotThread, liveBot } = useBotThread();

    // Get current composer mode to show mode-appropriate model for anonymous users
    const storeNewThreadMode = useModelStore((state) => state.newThreadMode);
    const storeThreadMode = useModelStore((state) => state.threadModes.get(threadId || ""));
    const currentMode = threadId ? (storeThreadMode ?? "text") : storeNewThreadMode;

    // For anonymous users: only show the free router model in text mode.
    // In image/video/audio modes, show the actual model selected by the mode switch
    // so the picker button reflects the correct mode-appropriate model.
    // A bot chat shows the bot's current model: runs use it, while the thread may still store an older one.
    const effectiveModelId = resolveRetiredModelId(liveBot?.model ?? (isAnonymous && currentMode === "text" ? ANONYMOUS_FREE_MODEL : model));
    const comparisonMode = useModelStore((state) => state.comparisonMode);
    const selectedModelsForComparison = useModelStore((state) => state.selectedModelsForComparison);
    const setComparisonMode = useModelStore((state) => state.setComparisonMode);
    const setSelectedModelsForComparison = useModelStore((state) => state.setSelectedModelsForComparison);

    const handleSelect = (modelId: string) => {
        // Single model selected — exit comparison mode (also clears selectedModelsForComparison)
        setComparisonMode(false);
        void changeModel(modelId);
    };

    const handleSelectMultiple = (modelIds: string[]) => {
        if (modelIds.length >= MIN_COMPARISON_MODELS) {
            setSelectedModelsForComparison(modelIds);
            setComparisonMode(true);
        } else {
            setComparisonMode(false);
        }
    };

    // The comparison trigger (provider chips and a count) needs the wider narrow-strip cap; only a single model's name is cut to 100px on a phone.
    const isComparing = !isAnonymous && comparisonMode && selectedModelsForComparison.length >= MIN_COMPARISON_MODELS;
    const baseClassName =
        className ||
        cn(
            "bg-transparent hover:bg-surface-row-hover dark:hover:bg-surface-row-hover rounded-lg text-foreground h-7 max-w-[200px] @max-[26rem]/strip:max-w-[160px]",
            "group-has-data-[tray-meter]/strip:min-w-0 group-has-data-[tray-meter]/strip:shrink group-has-data-[tray-meter]/strip:overflow-hidden",
            !isComparing && "max-sm:@max-[26rem]/strip:max-w-[130px]",
        );

    return (
        <>
            <div className={MODEL_SLOT}>
                <ModelPickerButton
                    className={baseClassName}
                    disabled={isBotThread || (Boolean(threadId) && isRunning)}
                    includeCustomModels
                    listenForShortcut
                    modelId={effectiveModelId}
                    onSelect={handleSelect}
                    onSelectMultiple={handleSelectMultiple}
                    selectedModelIds={isComparing ? selectedModelsForComparison : undefined}
                    size="sm"
                    variant="ghost"
                />
            </div>
            {canRouteAuto && autoModel && (
                // On, it decides per message, so the model beside it is only what it falls back to.
                <span className="text-muted-foreground pe-1 text-xs">{t`Auto`}</span>
            )}
            <AgentSwitchConfirmDialog onCancel={cancelSwitch} onConfirm={confirmSwitch} pending={pendingSwitch} />
        </>
    );
};

export default ComposerModelSelector;

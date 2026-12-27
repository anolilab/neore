"use client";

import { useLingui } from "@lingui/react/macro";
import type { ThreadPermissionMode } from "@neore/backend/chat/permission-mode";
import {
    COMPARISON_COLUMN_MODE_CODE,
    isThreadPermissionMode,
    MODE_ABOVE_CEILING_CODE,
    SUPERVISED_BY_LEAD_CODE,
    THREAD_PERMISSION_MODES,
} from "@neore/backend/chat/permission-mode";
import { useUnlockProof } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@neore/ui/components/dropdown-menu";
import cn from "@neore/ui/utils/cn";
import { ShieldCheckIcon, ShieldIcon, ShieldWarningIcon } from "@phosphor-icons/react";
import { skipToken, useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useId } from "react";

import { useIsImpersonating } from "@/features/admin/hooks/use-admin";
import { useChatIsRunning, useChatThread } from "@/features/chat/core/context/chat-context";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { useQueueEditStore } from "@/features/chat/core/stores/queue-edit-store";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { COMPOSER_STRIP_ON } from "./composer-strip-select";

/**
 * The server refused the save and changed nothing: the thread is a comparison column (its mode is the comparison's), its lead chat is supervised, or the mode is above
 * the organization's ceiling. The message is shown, and no queued prompt is held for a save that never started.
 */
const isRefusedSave = (error: unknown): boolean => {
    const code = (error as { data?: { code?: unknown } } | null)?.data?.code;

    return [COMPARISON_COLUMN_MODE_CODE, MODE_ABOVE_CEILING_CODE, SUPERVISED_BY_LEAD_CODE].includes(code as string);
};

/** The menu lists the backend's modes in this order (`THREAD_PERMISSION_MODES`); a mode added there is a compile error here until labelled. */
const MODE_ORDER = THREAD_PERMISSION_MODES;

const isMode = isThreadPermissionMode;

const MODE_ICONS: Record<ThreadPermissionMode, typeof ShieldIcon> = { auto: ShieldCheckIcon, full: ShieldWarningIcon, supervised: ShieldIcon };

interface ComposerPermissionModeProps {
    disabled?: boolean;
    mode: ThreadPermissionMode;
    /** Why the control cannot be changed here, shown with the mode. */
    note?: string;
    onModeChange: (mode: ThreadPermissionMode) => void;
}

/** The control itself: a menu of the three modes, each with a one-line description. */
export const ComposerPermissionMode: FC<ComposerPermissionModeProps> = ({ disabled, mode, note, onModeChange }) => {
    const { t } = useLingui();

    const labels: Record<ThreadPermissionMode, string> = {
        auto: t`Auto`,
        full: t`Full access`,
        supervised: t`Supervised`,
    };

    const descriptions: Record<ThreadPermissionMode, string> = {
        auto: t`Tools run on their own settings; a quick check can clear low-risk calls`,
        full: t`Tools run without asking, except those that need your answer and connected tools that send or pay`,
        supervised: t`Anything that is not a plain lookup asks first`,
    };

    const noteId = useId();
    const ModeIcon = MODE_ICONS[mode];
    // "Mode: Auto", so it is not a second bare "Auto" beside the model's "Auto model" toggle; its text is inside the aria-label ("Permission mode: Auto").
    const triggerText = (
        <>
            <ModeIcon aria-hidden="true" className={cn("size-3 shrink-0", mode === "full" && "text-attention")} />
            {/* Tools that run unasked are said in words at every width. */}
            {mode === "full" ? (
                <span className="text-attention">{labels.full}</span>
            ) : (
                <span className="@max-[40rem]/strip:sr-only">{t`Mode: ${labels[mode]}`}</span>
            )}
        </>
    );
    const buttonClass = cn(
        "bg-transparent hover:bg-surface-row-hover dark:hover:bg-surface-row-hover rounded-lg text-muted-foreground hover:text-foreground h-11 gap-1 px-2 sm:h-7",
        mode === "full" && COMPOSER_STRIP_ON,
    );

    // Read-only with a reason (a comparison column): no menu, and `aria-disabled` rather than `disabled`, so a keyboard user can still
    // focus the control and hear why it cannot be changed here.
    if (note) {
        return (
            <Button
                aria-describedby={noteId}
                aria-disabled="true"
                aria-label={t`Permission mode: ${labels[mode]}`}
                className={buttonClass}
                title={note}
                variant="ghost"
            >
                {triggerText}
                <span className="sr-only" id={noteId}>
                    {note}
                </span>
            </Button>
        );
    }

    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <Button aria-label={t`Permission mode: ${labels[mode]}`} className={buttonClass} disabled={disabled} variant="ghost">
                        {triggerText}
                    </Button>
                }
            />
            <DropdownMenuContent align="start" className="w-72" side="top">
                <DropdownMenuRadioGroup
                    aria-label={t`Permission mode`}
                    onValueChange={(value) => {
                        if (isMode(value)) {
                            onModeChange(value);
                        }
                    }}
                    value={mode}
                >
                    {MODE_ORDER.map((option) => {
                        const OptionIcon = MODE_ICONS[option];

                        return (
                            <DropdownMenuRadioItem className="flex-col items-start gap-0" key={option} value={option}>
                                <span className={cn("flex items-center gap-1.5 font-medium", option === "full" && "text-attention")}>
                                    <OptionIcon aria-hidden="true" className="size-3.5 shrink-0" />
                                    {labels[option]}
                                </span>
                                <span className="text-muted-foreground text-xs">{descriptions[option]}</span>
                            </DropdownMenuRadioItem>
                        );
                    })}
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

/** What every chat's permission-mode save is keyed under, ahead of its chat id: the tab-wide sender watches them all by it. */
export const PERMISSION_MODE_SAVE_KEY = "thread-permission-mode-save";

/** The mutation key of a thread's mode save. The composer waits on it: a turn sent before the save lands would run under the old mode. */
export const permissionModeSaveKey = (threadId: string) => [PERMISSION_MODE_SAVE_KEY, threadId] as const;

/** Whether a mode save for this thread is in flight. */
export const usePermissionModeSaving = (threadId: string | undefined): boolean =>
    useIsMutating({ exact: true, mutationKey: permissionModeSaveKey(threadId ?? "") }) > 0;

interface ShownPermissionModeState {
    isColumn: boolean;
    /** The mode being saved, when a selection has not landed yet. */
    pending: ThreadPermissionMode | undefined;
    /** What the control shows: the pending selection, else the mode the owner's runs use. */
    shown: ThreadPermissionMode;
}

/**
 * The mode the control shows for the open thread, and why: `null` while it is unknown or not shown (no thread yet, one the viewer
 * does not own, a host thread, a locked stub, an admin acting as the owner).
 */
const useShownPermissionModeState = (): ShownPermissionModeState | null => {
    const { thread, threadId } = useChatThread();
    const crpc = useCRPC();
    // A passcode-locked chat answers its owner only with the unlock proof, as the model selector sends it.
    const unlockProof = useUnlockProof(threadId);
    const { data: access } = useQuery(crpc.chat.sharing.getThreadAccess.queryOptions(threadId ? { threadId: threadId as never, unlockProof } : skipToken));
    const { data: impersonation } = useIsImpersonating();
    // Whether this thread is a comparison column: its parent's mode decides, so the control only shows it.
    const { data: relationship } = useQuery(
        crpc.agent.threads.getThreadRelationship.queryOptions(threadId && access?.isOwner === true ? { threadId: threadId as never, unlockProof } : skipToken),
    );
    // The mode the owner's runs use here (`modeOfThread`): a comparison column with a live parent runs under that parent's mode, whatever it holds.
    // `undefined` while it loads; `null` is an answer: the defaults (Auto).
    const { data: effective, isSuccess: effectiveKnown } = useQuery(
        // Owner-only: asked for once the ownership answer says so, so a shared viewer sends no request the server would refuse.
        crpc.chat.thread_state.getEffectivePermissionMode.queryOptions(threadId && access?.isOwner === true ? { threadId: threadId as never } : skipToken),
    );
    // The selection still saving for this chat, read from the query cache: it outlives this control, so a change of chat and back keeps it,
    // and it leaves the cache once the save settles or fails.
    const pendingModes = useMutationState({
        filters: { exact: true, mutationKey: permissionModeSaveKey(threadId ?? ""), status: "pending" },
        select: (mutation) => (mutation.state.variables as { mode: ThreadPermissionMode }).mode,
    });
    const pending = pendingModes.at(-1);

    // Until the thread has loaded, the menu is hidden: a host thread must never show an enabled control while its runner is unknown.
    // A locked thread read without its proof is a stub: metadata only, so it has no `userId` (`LOCKED_STUB_KEYS`). The owner's full row
    // always carries it. The model is no sign: an imported chat has none, and its owner still gets the menu.
    const lockedStub = Boolean(thread?.lockedAt) && thread?.userId === undefined;

    // An admin acting as the owner may not change what the owner's runs are allowed to do.
    if (!threadId || !thread || lockedStub || thread.runner === "host" || access?.isOwner !== true || impersonation?.isImpersonating === true) {
        return null;
    }

    const isColumn = relationship?.branchType === "comparison";

    // Until it is known whether this is a column and what its runs use, the stored mode could be the wrong one to show.
    if (relationship === undefined || (isColumn && !effectiveKnown)) {
        return null;
    }

    // What the runs use when the server names no mode: the defaults (Auto) for a column, whose parent never chose one, and the
    // thread's own stored mode otherwise.
    const fallback: ThreadPermissionMode = !isColumn && isMode(thread.permissionMode) ? thread.permissionMode : "auto";
    const stored: ThreadPermissionMode = isMode(effective) ? effective : fallback;

    return { isColumn, pending, shown: pending ?? stored };
};

/** The permission mode the control shows for the open thread, or `undefined` while unknown or not shown. */
export const useShownPermissionMode = (): ThreadPermissionMode | undefined => useShownPermissionModeState()?.shown;

/**
 * The control for the open cloud thread: shows the stored mode and writes it. Nothing for a thread that does not exist yet,
 * one the viewer does not own, or a host thread (its approvals keep their own rules).
 */
const ComposerThreadPermissionMode: FC = () => {
    const { t } = useLingui();
    const { threadId } = useChatThread();
    const crpc = useCRPC();
    const isRunning = useChatIsRunning();
    const state = useShownPermissionModeState();
    const queryClient = useQueryClient();
    const { mutateAsync } = useMutation({
        ...crpc.chat.thread_state.setThreadPermissionMode.mutationOptions(),
        mutationKey: permissionModeSaveKey(threadId ?? ""),
        // The menu reads the mode from the cached thread: the saved mode must show before the save reads as settled, so the selection
        // does not fall back to the old stored mode for a moment. TanStack awaits this before it reports the save as done.
        // Both handlers use the thread the save was for (its variables), not the chat shown when it settles: the user may have moved on.
        onSuccess: async (_data, variables) => {
            const saved = variables.threadId as never;

            await queryClient.invalidateQueries({ queryKey: crpc.chat.functions.getThread.queryKey({ threadId: saved }) });
            await queryClient.invalidateQueries({ queryKey: crpc.chat.thread_state.getEffectivePermissionMode.queryKey({ threadId: saved }) });
        },
        // Runs before the save stops reading as in flight, so the queue sees the failure before it may release a held prompt: a prompt
        // held for a save that did not land would otherwise go out under the stored mode. A refused save (a comparison column, the organization's ceiling) changed
        // nothing, so it holds nothing: only a save that failed after it was sent does.
        onError: (error, variables) => {
            const saved = variables.threadId as string;

            if (!isRefusedSave(error) && (usePromptQueueStore.getState().queues[saved]?.items.length ?? 0) > 0) {
                usePromptQueueStore.getState().setPaused(saved, true);
                // The pause is the failed save's: an explicit held send does not clear it (see the queue's release checks).
                useQueueEditStore.getState().markFailedSave(saved, true);
            }
        },
    });

    if (!threadId || !state) {
        return null;
    }

    return (
        <ComposerPermissionMode
            disabled={isRunning || state.pending !== undefined}
            mode={state.shown}
            note={state.isColumn ? t`This comparison's mode applies to every column. Change it on the comparison.` : undefined}
            onModeChange={(mode) => {
                mutateAsync({ mode, threadId: threadId as never })
                    .catch((error: unknown) => {
                        showError(error instanceof Error ? error : t`Could not change the permission mode. Please try again.`);
                    })
                    .catch(() => {});
            }}
        />
    );
};

export default ComposerThreadPermissionMode;

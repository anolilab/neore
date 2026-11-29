"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from "@neore/ui/components/alert-dialog";
import { Button } from "@neore/ui/components/button";
import { Switch } from "@neore/ui/components/switch";
import { ToggleGroup, ToggleGroupItem } from "@neore/ui/components/toggle-group";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Trash2Icon } from "lucide-react";
import type { FC, ReactNode } from "react";
import { useCallback, useId, useRef, useState } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useUpdateUserSettings, useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useMemoryStats } from "@/features/settings/hooks/use-memory-stats";
import { trackEvent } from "@/lib/analytics";
import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";

import MemoryDigestCard from "./memory-digest-card";
import MemoryExportButton from "./memory-export-button";
import MemoryFileImport from "./memory-file-import";
import MemoryImportDialog from "./memory-import-dialog";
import MemoryItem from "./memory-item";
import type { MemoryType } from "./memory-types";
import { isMemoryType, MEMORY_TYPES, useMemoryTypeLabels } from "./memory-types";
import RetiredMemories from "./retired-memories";
import ScheduleIdeasSwitch from "./schedule-ideas-switch";

type TypeFilter = MemoryType | "all";

/**
 * Formats a timestamp as a coarse "time ago" label. Lives outside the component so the
 * `Date.now()` read is not an impure call inside render.
 */
const formatRelativeTime = (timestamp: number | undefined, t: ReturnType<typeof useLingui>["t"]): string => {
    if (!timestamp) {
        return "";
    }

    const diff = Date.now() - timestamp;
    const minutes = Math.floor(diff / 60_000);

    if (minutes < 1) {
        return t`just now`;
    }

    if (minutes < 60) {
        return t`${minutes}m ago`;
    }

    const hours = Math.floor(diff / 3_600_000);

    if (hours < 24) {
        return t`${hours}h ago`;
    }

    const days = Math.floor(diff / 86_400_000);

    return t`${days}d ago`;
};

/**
 * Runs `run` unless a request it guards is still in flight (`running`), or, for a toast's "Try again", unless another
 * request began since the toast was shown (`since`: the count of requests then, and the count now).
 */
const unlessRunning = (running: { current: boolean }, run: () => void, since?: { runs: { current: number }; seen: number }): void => {
    if (!running.current && (since === undefined || since.runs.current === since.seen)) {
        run();
    }
};

interface ConfirmDeleteDialogProps {
    busy: boolean;
    confirmLabel: string;
    description: ReactNode;
    onConfirm: () => void;
    title: string;
    triggerLabel: string;
    /** Whether there is anything for it to delete: only then is it offered. */
    visible: boolean;
}

/**
 * A destructive button and its confirmation (Clear all, erase retired memories). The dialog stays mounted and only its
 * trigger hides when there is nothing to delete; a confirmation open then is closed, so it never comes back on its own
 * when something is stored again.
 */
const ConfirmDeleteDialog: FC<ConfirmDeleteDialogProps> = ({ busy, confirmLabel, description, onConfirm, title, triggerLabel, visible }) => {
    const { t } = useLingui();
    // Its action is not a close button, so confirming closes it here.
    const [open, setOpen] = useState(false);

    if (open && !visible) {
        setOpen(false);
    }

    return (
        <AlertDialog onOpenChange={setOpen} open={open && visible}>
            {/* Base UI composes via `render`, not Radix's `asChild`. Hidden, not removed: the dialog keeps its trigger. */}
            <AlertDialogTrigger render={<Button disabled={busy} hidden={!visible} size="sm" variant="destructive" />}>
                <Trash2Icon aria-hidden="true" className="mr-2 h-4 w-4" />
                {triggerLabel}
            </AlertDialogTrigger>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>{title}</AlertDialogTitle>
                    <AlertDialogDescription>{description}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>{t`Cancel`}</AlertDialogCancel>
                    <AlertDialogAction
                        onClick={() => {
                            setOpen(false);
                            onConfirm();
                        }}
                    >
                        {confirmLabel}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
};

const MemorySettings: FC = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data: userSettings } = useUserSettings();
    const updateSettingsMutation = useUpdateUserSettings();
    const typeLabels = useMemoryTypeLabels();
    const filterLabelId = useId();
    const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");

    // OPT-IN: absent means off, matching the backend's `isMemoryEnabled`.
    const memoryEnabled = userSettings?.memoryEnabled ?? false;

    // Fetch memories list (skip when memory is disabled to avoid unnecessary API calls)
    const { data: memories, refetch: refetchMemories } = useQuery({
        // Read by refetches, not a subscription: a shared bot's label comes from the global `botOwners` table, whose writes
        // on the bot owner's shard never reach a live query (docs/agents/lunora-upstream.md). It is read again whenever the
        // person comes back to the page, and after each change made here (`refresh`).
        ...crpc.memory.functions.listUserMemories.queryOptions({}, { live: false }),
        enabled: memoryEnabled,
        refetchOnWindowFocus: "always",
    });

    const { data: stats, isError: statsFailed, refetch: refetchStats } = useMemoryStats();

    // Moved by every change made here, so the open retired list is read again too (a delete takes retired rows with it).
    const [readCount, setReadCount] = useState(0);

    const refresh = useCallback(() => {
        void refetchMemories();
        void refetchStats();
        setReadCount((count) => count + 1);
    }, [refetchMemories, refetchStats]);

    const { isPending: isDeleting, mutate: deleteMemory } = useMutation({
        ...crpc.memory.functions.deleteMemory.mutationOptions(),
        onError: () => {
            toast.error(t`Failed to delete memory`);
        },
        onSuccess: () => {
            refresh();
            toast.success(t`Memory deleted`);
        },
    });

    const { isPending: isUpdating, mutate: updateMemory } = useMutation({
        ...crpc.memory.functions.updateMemory.mutationOptions(),
        onError: () => {
            toast.error(t`Failed to update memory`);
        },
        onSuccess: refresh,
    });

    const { isPending: isPinning, mutate: setPinned } = useMutation({
        ...crpc.memory.functions.setMemoryPinned.mutationOptions(),
        onError: () => {
            toast.error(t`Failed to update memory`);
        },
        onSuccess: refresh,
    });

    // Clear all: the server removes everything there was when it began, or stops early and says so. What it did not reach
    // stays listed, and "Try again" goes on from there.
    const { isPending: isClearingAll, mutate: clearAll } = useMutation({
        ...useLunoraActionOptions(api.memory.functions.clearAllUserMemories),
        // Lunora actions are not queued: offline, the click fails at once instead of waiting for a connection.
        networkMode: "always",
        onError: () => {
            refresh();
            toast.error(t`Failed to clear memories`);
        },
        onSuccess: (result) => {
            refresh();

            if (result.done) {
                const count = result.deleted;

                toast.success(t`Cleared ${count} memories`);

                return;
            }

            toast.error(t`Failed to clear memories`, { action: { label: t`Try again`, onClick: () => clearAll({}) } });
        },
        retry: 0,
    });

    // Where a stopped erase goes on, for "Try again" and the next press of the button: the rows before it stay (current
    // memories), and a walk from the first row would read them again. Kept until an erase finishes, never across a reload.
    const [eraseFrom, setEraseFrom] = useState<string | undefined>(undefined);
    // One erase at a time: a "Try again" from an older toast, pressed while one runs, could hand back an older cursor.
    const erasing = useRef(false);
    // The cursor the last erase failed from: a second failure in a row from it drops it (`onError`).
    const failedFrom = useRef<string | undefined>(undefined);
    // Erases begun: a toast's "Try again" acts only while none began after it, so a toast left from an earlier erase never
    // starts a new one, unconfirmed, after a later erase. The toasts of a stopped erase, dismissed once one is done.
    const eraseRuns = useRef(0);
    const stoppedToasts = useRef<(number | string)[]>([]);

    // Erase retired memories: every retired row, the ones the retired list hides included (sources of a summary deleted
    // before sources pointed at their summary), each removed as a delete removes it. Current memories stay.
    const { isPending: isErasingRetired, mutate: eraseRetired } = useMutation({
        ...useLunoraActionOptions(api.memory.functions.eraseRetiredMemories),
        networkMode: "always",
        onMutate: () => {
            erasing.current = true;
            eraseRuns.current += 1;
        },
        // Earlier writes of the call may have committed: the page reads again, and a retry goes on from the same place,
        // unless it failed from there twice in a row. Then the next erase starts from the first row, whose pass to the end
        // and restart cover the rest.
        onError: (_error, variables) => {
            refresh();

            const stuck = variables.cursor !== undefined && variables.cursor === failedFrom.current;
            const retry = stuck ? {} : variables;

            failedFrom.current = stuck ? undefined : variables.cursor;

            if (stuck) {
                setEraseFrom(undefined);
            }

            const seen = eraseRuns.current;

            stoppedToasts.current.push(
                toast.error(t`Failed to erase retired memories`, {
                    action: { label: t`Try again`, onClick: () => unlessRunning(erasing, () => eraseRetired(retry), { runs: eraseRuns, seen }) },
                }),
            );
        },
        onSettled: () => {
            erasing.current = false;
        },
        onSuccess: (result) => {
            refresh();
            failedFrom.current = undefined;

            if (result.done) {
                const count = result.deleted;

                setEraseFrom(undefined);

                for (const id of stoppedToasts.current) {
                    toast.dismiss(id);
                }

                stoppedToasts.current = [];
                toast.success(t`Erased ${count} retired memories`);

                return;
            }

            const from = result.cursor ?? undefined;

            setEraseFrom(from);

            const seen = eraseRuns.current;

            stoppedToasts.current.push(
                toast.error(t`Failed to erase retired memories`, {
                    action: { label: t`Try again`, onClick: () => unlessRunning(erasing, () => eraseRetired({ cursor: from }), { runs: eraseRuns, seen }) },
                }),
            );
        },
        retry: 0,
    });

    const setMemoryEnabled = useCallback(
        async (enabled: boolean) => {
            try {
                await updateSettingsMutation.mutateAsync({ memoryEnabled: enabled });
                trackEvent("memory_toggled", { enabled });
                toast.success(enabled ? t`Memory enabled` : t`Memory disabled`);
            } catch {
                toast.error(t`Failed to update setting`);
            }
        },
        [updateSettingsMutation, t],
    );

    const handleToggleMemory = useCallback(async () => setMemoryEnabled(!memoryEnabled), [memoryEnabled, setMemoryEnabled]);
    const handleEnableMemory = useCallback(async () => setMemoryEnabled(true), [setMemoryEnabled]);

    const visible = (memories ?? []).filter((memory) => typeFilter === "all" || memory.type === typeFilter);
    // What Clear all removes: the current memories and the history kept behind them. With only history left (a memory
    // that is only a secret can't be brought back) it is the one way to remove it. The count comes from one read that
    // stops at 2,000 rows: past it the dialog says "2000+", never fewer than it deletes. Digests alone keep it offered.
    const clearableCount = (stats?.total ?? 0) + (stats?.retired ?? 0);
    // A failed read is not "nothing stored": Clear all stays offered, and the clear finds what there is.
    const somethingStored = statsFailed || clearableCount > 0 || stats?.hasDigests === true;
    const clearable = { total: stats?.capped === true ? `${String(clearableCount)}+` : clearableCount };
    const retiredCount = stats?.retired ?? 0;
    const retired = { total: stats?.capped === true ? `${String(retiredCount)}+` : retiredCount };
    // Counted by the retired index, so a count of none is none. A failed read is not "none": the erase stays offered.
    const retiredStored = statsFailed || retiredCount > 0;
    const busy = isDeleting || isUpdating || isPinning;
    const relativeTime = (timestamp: number) => formatRelativeTime(timestamp, t);

    return (
        <SettingsCard
            description={t`The AI learns from your conversations to personalize its responses, and reflects on what it learned each night. Everything it remembers is listed here — edit, retype, pin or delete any of it.`}
            title={t`Memory`}
        >
            <SettingsRow
                control={<Switch checked={memoryEnabled} id="memory-enabled-switch" onCheckedChange={handleToggleMemory} />}
                htmlFor="memory-enabled-switch"
                title={t`Enable memory`}
            />

            <ScheduleIdeasSwitch memoryEnabled={memoryEnabled} />

            {/* Outside the enabled block: with memory off the import offers to turn it on first, and what is stored can still be cleared. */}
            <div className="border-border/50 flex flex-wrap items-center gap-2 border-t py-3">
                <MemoryImportDialog memoryEnabled={memoryEnabled} onEnableMemory={handleEnableMemory} onImported={refresh} />
                <ConfirmDeleteDialog
                    busy={isClearingAll || isErasingRetired}
                    confirmLabel={t`Delete All`}
                    description={
                        <>
                            {/* With no count read, the confirmation names none. */}
                            {statsFailed
                                ? t`This will permanently delete all memories and their daily digests.`
                                : t`This will permanently delete all ${clearable.total} memories and their daily digests.`}
                            {/* With memory off, clearing turns nothing on. */}
                            {memoryEnabled && <> {t`The AI will start learning fresh from your next conversation.`}</>}
                        </>
                    }
                    onConfirm={() => clearAll({})}
                    title={t`Clear all memories?`}
                    triggerLabel={t`Clear All Memories`}
                    visible={somethingStored}
                />
                <ConfirmDeleteDialog
                    busy={isClearingAll || isErasingRetired}
                    confirmLabel={t`Erase`}
                    description={
                        statsFailed
                            ? t`This will permanently delete all retired memories, including ones the retired list doesn't show, such as facts a deleted summary replaced. Your current memories stay. Daily digests that drew on them lose their summary, and so may older digests.`
                            : t`This will permanently delete ${retired.total} retired memories, including ones the retired list doesn't show, such as facts a deleted summary replaced. Your current memories stay. Daily digests that drew on them lose their summary, and so may older digests.`
                    }
                    onConfirm={() => unlessRunning(erasing, () => eraseRetired({ cursor: eraseFrom }))}
                    title={t`Erase retired memories?`}
                    triggerLabel={t`Erase Retired Memories`}
                    visible={retiredStored}
                />
                {/* A server error shows as one, never as an empty state. */}
                {statsFailed && (
                    <div className="flex items-center gap-2" role="alert">
                        <p className="text-destructive text-xs">{t`Memory counts could not be loaded.`}</p>
                        <Button onClick={async () => await refetchStats()} size="sm" variant="outline">
                            {t`Try again`}
                        </Button>
                    </div>
                )}
            </div>

            <div className="border-border/50 border-t py-3">
                <MemoryFileImport memoryEnabled={memoryEnabled} onImported={refresh} />
            </div>

            <div className="border-border/50 border-t py-3">
                <MemoryExportButton />
            </div>

            {memoryEnabled && (
                <>
                    <MemoryDigestCard />

                    <div className="border-border/50 space-y-3 border-t py-3">
                        {/* Stats */}
                        {stats && stats.total > 0 && (
                            <div className="text-muted-foreground text-xs">
                                {t`${stats.total} memories`}
                                {stats.pinned > 0 && <> · {t`${stats.pinned} pinned`}</>}
                            </div>
                        )}

                        {/* Browse by type */}
                        {memories && memories.length > 0 && (
                            <div className="space-y-1">
                                <span className="sr-only" id={filterLabelId}>{t`Filter memories by type`}</span>
                                <ToggleGroup
                                    aria-labelledby={filterLabelId}
                                    className="flex-wrap"
                                    onValueChange={(value) => {
                                        const next = value?.[0];

                                        setTypeFilter(isMemoryType(next) ? next : "all");
                                    }}
                                    size="sm"
                                    spacing={1}
                                    value={[typeFilter]}
                                    variant="outline"
                                >
                                    <ToggleGroupItem value="all">{t`All (${memories.length})`}</ToggleGroupItem>
                                    {MEMORY_TYPES.map((type) => (
                                        <ToggleGroupItem key={type} value={type}>
                                            {`${typeLabels[type]} (${String(stats?.byType[type] ?? 0)})`}
                                        </ToggleGroupItem>
                                    ))}
                                </ToggleGroup>
                            </div>
                        )}

                        {/* Memory list */}
                        {visible.length > 0 ? (
                            <ul aria-label={t`Memories`} className="-mx-2 max-h-96 overflow-y-auto px-2">
                                {visible.map((memory) => (
                                    <MemoryItem
                                        busy={busy}
                                        key={memory._id}
                                        memory={memory}
                                        onDelete={(memoryId) => deleteMemory({ memoryId })}
                                        onSave={(memoryId, changes) => updateMemory({ memoryId, ...changes })}
                                        onTogglePin={(memoryId, pinned) => setPinned({ memoryId, pinned })}
                                        relativeTime={relativeTime}
                                    />
                                ))}
                            </ul>
                        ) : (
                            <div className="text-muted-foreground py-2 text-sm">
                                {memories && memories.length > 0
                                    ? t`No memories of this type.`
                                    : t`No memories yet. The AI will start learning from your conversations automatically.`}
                            </div>
                        )}
                    </div>

                    <div className="border-border/50 border-t py-3">
                        <RetiredMemories onBroughtBack={refresh} readCount={readCount} />
                    </div>
                </>
            )}
        </SettingsCard>
    );
};

export default MemorySettings;

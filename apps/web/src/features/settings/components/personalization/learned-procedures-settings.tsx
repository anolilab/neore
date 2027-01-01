"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@neore/ui/components/alert-dialog";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { StatusMessage } from "@neore/ui/components/status-message";
import { Switch } from "@neore/ui/components/switch";
import { ArchiveIcon, ArrowCounterClockwiseIcon, CaretDownIcon, EyeIcon, LockIcon, PencilSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC, RefObject } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useImpersonating } from "@/features/admin/hooks/use-is-impersonating";
import { useEffectiveSetting } from "@/features/auth/hooks/use-effective-setting";
import { useUpdateUserSettings, useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useCRPC } from "@/lib/lunora/crpc";
import { TOUCH_TARGET } from "@/lib/touch-target";

import { EditProcedureDialog, ViewProcedureDialog } from "./learned-procedure-dialogs";
import type { LearnedGroup, LearnedProcedure } from "./learned-procedures-model";
import { accountStopped, groupByScope } from "./learned-procedures-model";

/** Project names read one by one, as the thread list does for projects it has not listed: at most this many per page. */
const MAX_PROJECT_LOOKUPS = 20;

/** The server's own words for a refusal (a cap, a lock, a blocked session), else the fallback. */
const messageOf = (error: unknown, fallback: string): string => (error instanceof Error && error.message ? error.message : fallback);

interface RowActions {
    busy: boolean;
    /** The three that take a row out of its list resolve true when they did. */
    onArchive: (id: string) => Promise<boolean>;
    onBringBack: (id: string) => Promise<boolean>;
    onDelete: (id: string) => Promise<boolean>;
    onSave: (id: string, fields: { steps: string; title: string; whenToUse: string }) => Promise<boolean>;
}

interface ProcedureRowProps extends RowActions {
    archived: boolean;
    procedure: LearnedProcedure;
    rowRef: (node: HTMLLIElement | null) => void;
}

const ProcedureRow: FC<ProcedureRowProps> = ({ archived, busy, onArchive, onBringBack, onDelete, onSave, procedure, rowRef }) => {
    const { i18n, t } = useLingui();
    const titleId = useId();
    const lockNoteId = useId();
    // The server refuses an admin acting as the owner any edit or delete of a procedure the owner edited; unknown counts as acting.
    const impersonating = useImpersonating();
    const ownerLocked = impersonating && procedure.lockedAt !== undefined;
    const [view, setView] = useState(false);
    const [edit, setEdit] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const iconButton = {
        "aria-describedby": titleId,
        className: TOUCH_TARGET,
        disabled: busy,
        focusableWhenDisabled: true,
        size: "icon-xs",
        variant: "ghost",
    } as const;
    // Kept focusable, so the reason is read when it is reached.
    const lockedButton = { "aria-describedby": `${titleId} ${lockNoteId}`, disabled: true } as const;

    return (
        <li className="not-first:border-border/50 space-y-1 py-3 text-sm not-first:border-t" ref={rowRef}>
            <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium" id={titleId}>
                    {procedure.title}
                </span>
                {procedure.lockedAt !== undefined && (
                    <Badge variant="outline">
                        <LockIcon aria-hidden="true" className="size-3" />
                        {t`Locked`}
                    </Badge>
                )}
                {procedure.editedByImpersonator === true && <Badge variant="outline">{t`Changed by an admin`}</Badge>}
                <div className="ml-auto flex items-center gap-0.5">
                    <Button aria-label={t`View steps`} onClick={() => setView(true)} {...iconButton}>
                        <EyeIcon aria-hidden="true" className="size-3" />
                    </Button>
                    {archived ? (
                        <Button aria-label={t`Bring back`} data-action="bring-back" onClick={async () => await onBringBack(procedure._id)} {...iconButton}>
                            <ArrowCounterClockwiseIcon aria-hidden="true" className="size-3" />
                        </Button>
                    ) : (
                        <>
                            <Button aria-label={t`Edit`} onClick={() => setEdit(true)} {...iconButton} {...(ownerLocked && lockedButton)}>
                                <PencilSimpleIcon aria-hidden="true" className="size-3" />
                            </Button>
                            <Button aria-label={t`Archive`} data-action="archive" onClick={async () => await onArchive(procedure._id)} {...iconButton}>
                                <ArchiveIcon aria-hidden="true" className="size-3" />
                            </Button>
                        </>
                    )}
                    <Button
                        aria-label={t`Delete`}
                        data-action="delete"
                        onClick={() => setConfirmDelete(true)}
                        {...iconButton}
                        {...(ownerLocked && lockedButton)}
                    >
                        <TrashIcon aria-hidden="true" className="size-3" />
                    </Button>
                </div>
            </div>
            <p className="text-muted-foreground">{t`When to use: ${procedure.whenToUse}`}</p>
            {ownerLocked && (
                <p className="text-muted-foreground text-xs" id={lockNoteId}>
                    {t`Its owner edited this procedure, so it can't be edited or deleted while you act as them.`}
                </p>
            )}
            <p className="text-muted-foreground text-xs">{t`Last used ${i18n.date(new Date(procedure.lastUsedAt), { dateStyle: "medium" })}`}</p>

            <ViewProcedureDialog onOpenChange={setView} open={view} procedure={procedure} />
            <EditProcedureDialog onOpenChange={setEdit} onSave={async (fields) => await onSave(procedure._id, fields)} open={edit} procedure={procedure} />
            <AlertDialog onOpenChange={setConfirmDelete} open={confirmDelete}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{t`Delete this procedure?`}</AlertDialogTitle>
                        <AlertDialogDescription>{t`“${procedure.title}” will be deleted for good.`}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel className={TOUCH_TARGET}>{t`Cancel`}</AlertDialogCancel>
                        <AlertDialogAction
                            className={TOUCH_TARGET}
                            onClick={async () => {
                                setConfirmDelete(false);
                                await onDelete(procedure._id);
                            }}
                            variant="destructive"
                        >
                            {t`Delete`}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </li>
    );
};

/** The row a focused button belonged to, and the rows beside it, noted before the action runs. */
interface LeavingRow {
    action: "archive" | "bring-back" | "delete";
    id: string;
    next?: string;
    previous?: string;
}

interface FocusAfterLeave {
    /** The three actions that take a row out of the list, each noting its neighbours first. */
    actions: Pick<RowActions, "onArchive" | "onBringBack" | "onDelete">;
    rowRef: (id: string) => (node: HTMLLIElement | null) => void;
}

/**
 * A row that archived, came back or was deleted takes the focused button with it. Once it is gone from the list, focus goes
 * to the same action on the row after it, else the one before it, else `fallback` (the list's heading, or its toggle): never
 * back to the page's start. It lives above the list, which unmounts with its last row.
 */
const useFocusAfterLeave = (groups: LearnedGroup[], rowActions: RowActions, fallback: RefObject<HTMLElement | null>, readFailed: boolean): FocusAfterLeave => {
    const rows = useRef(new Map<string, HTMLLIElement>());
    const [leaving, setLeaving] = useState<LeavingRow | null>(null);

    useLayoutEffect(() => {
        if (leaving === null) {
            return;
        }

        // The read after the change failed, so the row is still shown: the move is dropped, never kept for a later read.
        if (readFailed) {
            setLeaving(null);

            return;
        }

        if (groups.some((group) => group.rows.some((procedure) => procedure._id === leaving.id))) {
            return;
        }

        // Only a focus the removal itself dropped (to the page body) is moved: a person who tabbed elsewhere while the change ran keeps their place.
        if (document.activeElement !== document.body) {
            setLeaving(null);

            return;
        }

        const buttonOf = (id: string | undefined) =>
            id === undefined ? null : (rows.current.get(id)?.querySelector<HTMLElement>(`[data-action="${CSS.escape(leaving.action)}"]`) ?? null);

        (buttonOf(leaving.next) ?? buttonOf(leaving.previous) ?? fallback.current)?.focus();
        setLeaving(null);
    }, [fallback, groups, leaving, readFailed]);

    const leave = (action: LeavingRow["action"], run: (id: string) => Promise<boolean>) => async (id: string) => {
        // Across the list's groups, in the order they render: the last row of one group is followed by the first of the next.
        const siblings = groups.flatMap((group) => group.rows);
        const index = siblings.findIndex((procedure) => procedure._id === id);

        setLeaving({ action, id, next: siblings[index + 1]?._id, previous: siblings[index - 1]?._id });

        const done = await run(id);

        // A refused change leaves the row, and the focus, where they were.
        if (!done) {
            setLeaving(null);
        }

        return done;
    };

    return {
        actions: {
            onArchive: leave("archive", rowActions.onArchive),
            onBringBack: leave("bring-back", rowActions.onBringBack),
            onDelete: leave("delete", rowActions.onDelete),
        },
        rowRef: (id) => (node) => {
            if (node === null) {
                rows.current.delete(id);
            } else {
                rows.current.set(id, node);
            }
        },
    };
};

interface GroupsProps extends Omit<RowActions, "onArchive" | "onBringBack" | "onDelete"> {
    archived: boolean;
    botNames: ReadonlyMap<string, string>;
    focus: FocusAfterLeave;
    groups: LearnedGroup[];
    projectNames: ReadonlyMap<string, string>;
}

/** The rows by scope, each under its own heading. A name that could not be read gets a neutral label. */
const ProcedureGroups: FC<GroupsProps> = ({ archived, botNames, focus, groups, projectNames, ...actions }) => {
    const { t } = useLingui();
    const headingBase = useId();

    return (
        <>
            {groups.map((group) => {
                const { scope } = group;
                let label = t`Your own`;

                if (scope.kind === "bot") {
                    label = t`Bot · ${botNames.get(scope.id) ?? t`A bot`}`;
                } else if (scope.kind === "project") {
                    label = t`Project · ${projectNames.get(scope.id) ?? t`A project`}`;
                }

                const headingId = `${headingBase}-${group.key}`;
                const count = group.rows.length;

                return (
                    <section aria-labelledby={headingId} className="space-y-1" key={group.key}>
                        <h4 className="text-sm font-semibold" id={headingId}>
                            {label}
                        </h4>
                        {!archived && group.stopped && (
                            <p className="text-muted-foreground bg-muted rounded-md p-2 text-xs">
                                {t`Capture has stopped here: all ${count} procedures are ones you edited. Archive or delete one so new ones can be saved.`}
                            </p>
                        )}
                        <ul aria-labelledby={headingId}>
                            {group.rows.map((procedure) => (
                                <ProcedureRow
                                    archived={archived}
                                    key={procedure._id}
                                    procedure={procedure}
                                    rowRef={focus.rowRef(procedure._id)}
                                    {...actions}
                                    {...focus.actions}
                                />
                            ))}
                        </ul>
                    </section>
                );
            })}
        </>
    );
};

interface LoadStateProps {
    failed: boolean;
    onRetry: () => Promise<unknown>;
    pending: boolean;
}

const LoadState: FC<LoadStateProps> = ({ failed, onRetry, pending }) => {
    const { t } = useLingui();

    if (pending) {
        return (
            <p className="text-muted-foreground text-xs" role="status">
                {t`Loading learned procedures…`}
            </p>
        );
    }

    return failed ? (
        <div className="space-y-1" role="alert">
            <p className="text-destructive text-xs">{t`Learned procedures could not be loaded.`}</p>
            <Button className={TOUCH_TARGET} onClick={onRetry} size="sm" variant="outline">
                {t`Try again`}
            </Button>
        </div>
    ) : null;
};

const LearnedProceduresSettings: FC = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { data: userSettings } = useUserSettings();
    const managed = useEffectiveSetting();
    const updateSettings = useUpdateUserSettings();
    const regionId = useId();
    const [archivedOpen, setArchivedOpen] = useState(false);
    // Where focus goes when the last row of a list leaves it: the active list's heading, the archive's own toggle.
    const activeHeadingRef = useRef<HTMLHeadingElement>(null);
    const archivedToggleRef = useRef<HTMLButtonElement>(null);

    // OPT-IN: absent means off. Capture also needs memory, so with memory off the switch can only be turned off.
    const enabled = userSettings?.learnedSkillsEnabled === true;
    const memoryEnabled = managed.value("memoryEnabled", userSettings?.memoryEnabled) ?? false;

    // The list is bounded by the server (every active and archived row the caps allow, at most 300) and has no cursor.
    // Read by refetches, not a subscription: every procedure a run reads bumps its use counter, which would push up to 300 rows of
    // steps to each open settings page. It is read again each time the card mounts, when the person comes back to the window, and after
    // each change made here.
    const active = useQuery({
        ...crpc.skills.learned_functions.listLearnedSkills.queryOptions({ status: "active" }, { live: false }),
        refetchOnMount: "always",
        refetchOnWindowFocus: "always",
    });
    const archived = useQuery({
        ...crpc.skills.learned_functions.listLearnedSkills.queryOptions({ status: "archived" }, { live: false }),
        enabled: archivedOpen,
        refetchOnMount: "always",
        refetchOnWindowFocus: "always",
    });
    const activeGroups = groupByScope(active.data ?? []);
    const archivedGroups = groupByScope(archived.data ?? []);
    const everyGroup = [...activeGroups, ...(archivedOpen ? archivedGroups : [])];

    const botIds = new Set(everyGroup.filter((group) => group.scope.kind === "bot").map((group) => group.key.slice("bot:".length)));
    const projectIds = [...new Set(everyGroup.filter((group) => group.scope.kind === "project").map((group) => group.key.slice("project:".length)))].slice(
        0,
        MAX_PROJECT_LOOKUPS,
    );
    const bots = useQuery({ ...crpc.bots.functions.listBots.queryOptions({}, { live: false }), enabled: botIds.size > 0 });
    const projectResults = useQueries({
        queries: projectIds.map((projectId) => crpc.projects.functions.getProject.queryOptions({ projectId: projectId as Id<"projects"> }, { live: false })),
    });
    const botNames = new Map((bots.data ?? []).map((bot: { _id: string; name: string }) => [bot._id, bot.name]));
    const projectNames = new Map<string, string>();

    projectIds.forEach((projectId, index) => {
        const title = projectResults[index]?.data?.title;

        if (title) {
            projectNames.set(projectId, title);
        }
    });

    // Resolves once both lists are read again (a closed archive is only marked stale), so a change counts as done only when the
    // rows show it: an edit dialog reopened right after a save starts from the saved text, never the one it replaced.
    const refresh = async () => {
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: crpc.skills.learned_functions.listLearnedSkills.queryKey({ status: "active" }) }),
            queryClient.invalidateQueries({ queryKey: crpc.skills.learned_functions.listLearnedSkills.queryKey({ status: "archived" }) }),
        ]);
    };

    // Refused at once while offline (`onlineOnly`), never paused for the reconnect: a paused write would hold the edit dialog on
    // "Saving…" and the rows busy until the connection came back.
    const failFast = [{ networkMode: "always", retry: 0 }, { onlineOnly: true }] as const;
    const update = useMutation(crpc.skills.learned_functions.updateLearnedSkill.mutationOptions(...failFast));
    const archive = useMutation(crpc.skills.learned_functions.archiveLearnedSkill.mutationOptions(...failFast));
    const bringBack = useMutation(crpc.skills.learned_functions.bringBackLearnedSkill.mutationOptions(...failFast));
    const remove = useMutation(crpc.skills.learned_functions.deleteLearnedSkill.mutationOptions(...failFast));
    // Changes still running, each until the lists are read again after it: the rows stay busy across that read too, so a second
    // archive or delete cannot start before the first row has left and taken its focus move with it.
    const [settling, setSettling] = useState(0);
    const busy = settling > 0;

    // Resolves true when the change went through; a refusal (a cap, a lock) shows the server's own message.
    const settle = async (change: Promise<unknown>, done: string, failed: string): Promise<boolean> => {
        setSettling((count) => count + 1);

        return await change
            .then(async () => {
                toast.success(done);
                await refresh();

                return true;
            })
            .catch((error: unknown) => {
                toast.error(messageOf(error, failed));

                return false;
            })
            .then((outcome) => {
                setSettling((count) => count - 1);

                return outcome;
            });
    };

    const impersonating = useImpersonating();

    const actions: RowActions = {
        busy,
        onArchive: async (id) => await settle(archive.mutateAsync({ id }), t`Procedure archived`, t`Failed to archive procedure`),
        onBringBack: async (id) => await settle(bringBack.mutateAsync({ id }), t`Procedure brought back`, t`Failed to bring back procedure`),
        onDelete: async (id) => await settle(remove.mutateAsync({ id }), t`Procedure deleted`, t`Failed to delete procedure`),
        onSave: async (id, fields) =>
            await settle(
                update.mutateAsync({ id, ...fields }),
                impersonating ? t`Procedure saved` : t`Procedure saved and locked`,
                t`Failed to save procedure`,
            ),
    };

    const toggle = (checked: boolean) => {
        // A switch sends exactly the value it shows (`updateExact`): rebuilt from the cache at its turn, a quick on then off would
        // send two `false` writes, report an enable that never happened, and skip the server's refusal of one.
        updateSettings
            .updateExact({ learnedSkillsEnabled: checked })
            .then(() => {
                toast.success(checked ? t`Learned procedures enabled` : t`Learned procedures disabled`);

                return undefined;
            })
            .catch((error: unknown) => {
                // Turning it on from an impersonated or grant session is refused with the server's own message.
                toast.error(messageOf(error, t`Failed to update setting`));
            });
    };

    const activeCount = active.data?.length ?? 0;
    const hasRows = activeCount > 0;
    const captureOff = !enabled || !memoryEnabled;
    const activeFocus = useFocusAfterLeave(activeGroups, actions, activeHeadingRef, active.isError);
    const archivedFocus = useFocusAfterLeave(archivedGroups, actions, archivedToggleRef, archived.isError);
    // A list whose last read failed still shows its earlier rows, beside the error and its retry: their actions wait for a good
    // read, so an edit never starts from text the server may already have replaced.
    const listProps = { botNames, onSave: actions.onSave, projectNames };

    return (
        <SettingsCard
            description={t`The assistant saves steps it worked out, using only what you typed, and suggests them in later chats. You can view, edit, archive or delete each one.`}
            title={t`Learned procedures`}
        >
            <SettingsRow
                control={
                    <Switch
                        aria-describedby="learned-procedures-description"
                        checked={enabled}
                        // Off until the settings load; with memory off it can still be turned off, never on.
                        disabled={userSettings === undefined || (!enabled && (managed.pending || managed.unavailable || !memoryEnabled))}
                        id="learned-procedures-switch"
                        onCheckedChange={toggle}
                    />
                }
                description={
                    <>
                        {t`After a long or corrected chat, the assistant keeps the steps as a procedure and offers it later. Your saved procedures stay when you turn this off.`}
                        {!memoryEnabled && <> {t`This needs memory, which is off.`}</>}
                    </>
                }
                descriptionId="learned-procedures-description"
                htmlFor="learned-procedures-switch"
                title={t`Save learned procedures`}
            />

            <div className="border-border/50 space-y-3 border-t py-3">
                <h3 className="sr-only" ref={activeHeadingRef} tabIndex={-1}>
                    {t`Saved procedures`}
                </h3>
                <StatusMessage className="text-muted-foreground text-xs">
                    {captureOff && hasRows && t`Capture is off; your saved procedures stay.`}
                </StatusMessage>
                {accountStopped(active.data ?? []) && (
                    <p className="text-muted-foreground bg-muted rounded-md p-2 text-xs">
                        {t`Capture has stopped: all ${activeCount} of your procedures are ones you edited. Archive or delete one so new ones can be saved.`}
                    </p>
                )}
                <LoadState failed={active.isError} onRetry={async () => await active.refetch()} pending={active.isPending} />
                {active.isSuccess && !hasRows && <p className="text-muted-foreground text-sm">{t`No learned procedures yet.`}</p>}
                {hasRows && (
                    <div
                        aria-label={t`Learned procedures`}
                        className="focus-visible:ring-ring/30 -mx-2 max-h-96 space-y-3 overflow-y-auto rounded-md px-2 outline-none focus-visible:ring-[2px]"
                        role="region"
                        // A height-limited list a keyboard must be able to scroll.
                        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region takes focus to be scrolled by keyboard
                        tabIndex={0}
                    >
                        <ProcedureGroups archived={false} focus={activeFocus} groups={activeGroups} {...listProps} busy={busy || active.isError} />
                    </div>
                )}
            </div>

            <section className="border-border/50 space-y-2 border-t py-3">
                <Button
                    aria-controls={regionId}
                    aria-expanded={archivedOpen}
                    className={`w-full justify-between ${TOUCH_TARGET}`}
                    onClick={() => setArchivedOpen((previous) => !previous)}
                    ref={archivedToggleRef}
                    size="sm"
                    variant="ghost"
                >
                    {t`Archived procedures`}
                    <CaretDownIcon aria-hidden="true" className={archivedOpen ? "h-4 w-4 rotate-180" : "h-4 w-4"} />
                </Button>
                {archivedOpen && (
                    <div className="space-y-3" id={regionId}>
                        <p className="text-muted-foreground text-xs">{t`Procedures you archived, or that were archived to make room. Bring one back to use it again.`}</p>
                        <LoadState failed={archived.isError} onRetry={async () => await archived.refetch()} pending={archived.isPending} />
                        {archived.isSuccess && archivedGroups.length === 0 && <p className="text-muted-foreground text-xs">{t`No archived procedures.`}</p>}
                        {archivedGroups.length > 0 && (
                            <div
                                aria-label={t`Archived procedures`}
                                className="focus-visible:ring-ring/30 -mx-2 max-h-96 space-y-3 overflow-y-auto rounded-md px-2 outline-none focus-visible:ring-[2px]"
                                role="region"
                                // A height-limited list a keyboard must be able to scroll, like the active one.
                                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region takes focus to be scrolled by keyboard
                                tabIndex={0}
                            >
                                <ProcedureGroups archived focus={archivedFocus} groups={archivedGroups} {...listProps} busy={busy || archived.isError} />
                            </div>
                        )}
                    </div>
                )}
            </section>
        </SettingsCard>
    );
};

export default LearnedProceduresSettings;

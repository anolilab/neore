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
import { Switch } from "@neore/ui/components/switch";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArchiveIcon, ChevronDownIcon, EyeIcon, LockIcon, PencilIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import type { FC } from "react";
import { useId, useState } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useUpdateUserSettings, useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useCRPC } from "@/lib/lunora/crpc";
import { TOUCH_TARGET } from "@/lib/touch-target";

import { EditProcedureDialog, ViewProcedureDialog } from "./learned-procedure-dialogs";
import type { LearnedGroup, LearnedProcedure } from "./learned-procedures-model";
import { groupByScope } from "./learned-procedures-model";

/** Project names read one by one, as the thread list does for projects it has not listed: at most this many per page. */
const MAX_PROJECT_LOOKUPS = 20;

/** The server's own words for a refusal (a cap, a lock, a blocked session), else the fallback. */
const messageOf = (error: unknown, fallback: string): string => (error instanceof Error && error.message ? error.message : fallback);

interface RowActions {
    busy: boolean;
    onArchive: (id: string) => Promise<unknown>;
    onBringBack: (id: string) => Promise<unknown>;
    onDelete: (id: string) => Promise<unknown>;
    onSave: (id: string, fields: { steps: string; title: string; whenToUse: string }) => Promise<boolean>;
}

interface ProcedureRowProps extends RowActions {
    archived: boolean;
    procedure: LearnedProcedure;
}

const ProcedureRow: FC<ProcedureRowProps> = ({ archived, busy, onArchive, onBringBack, onDelete, onSave, procedure }) => {
    const { i18n, t } = useLingui();
    const titleId = useId();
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

    return (
        <li className="not-first:border-border/50 space-y-1 py-3 text-sm not-first:border-t">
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
                <div className="ml-auto flex items-center gap-0.5">
                    <Button aria-label={t`View`} onClick={() => setView(true)} {...iconButton}>
                        <EyeIcon aria-hidden="true" className="size-3" />
                    </Button>
                    {archived ? (
                        <Button aria-label={t`Bring back`} onClick={async () => await onBringBack(procedure._id)} {...iconButton}>
                            <RotateCcwIcon aria-hidden="true" className="size-3" />
                        </Button>
                    ) : (
                        <>
                            <Button aria-label={t`Edit`} onClick={() => setEdit(true)} {...iconButton}>
                                <PencilIcon aria-hidden="true" className="size-3" />
                            </Button>
                            <Button aria-label={t`Archive`} onClick={async () => await onArchive(procedure._id)} {...iconButton}>
                                <ArchiveIcon aria-hidden="true" className="size-3" />
                            </Button>
                        </>
                    )}
                    <Button aria-label={t`Delete`} onClick={() => setConfirmDelete(true)} {...iconButton}>
                        <Trash2Icon aria-hidden="true" className="size-3" />
                    </Button>
                </div>
            </div>
            <p className="text-muted-foreground">{t`When to use: ${procedure.whenToUse}`}</p>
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

interface GroupsProps extends RowActions {
    archived: boolean;
    botNames: ReadonlyMap<string, string>;
    groups: LearnedGroup[];
    projectNames: ReadonlyMap<string, string>;
}

/** The rows by scope, each under its own heading. A name that could not be read gets a neutral label. */
const ProcedureGroups: FC<GroupsProps> = ({ archived, botNames, groups, projectNames, ...actions }) => {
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
                            <p className="text-muted-foreground bg-muted rounded-md p-2 text-xs" role="status">
                                {t`Capture has stopped here: all ${count} procedures are ones you edited. Archive or delete one so new ones can be saved.`}
                            </p>
                        )}
                        <ul aria-labelledby={headingId}>
                            {group.rows.map((procedure) => (
                                <ProcedureRow archived={archived} key={procedure._id} procedure={procedure} {...actions} />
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
    const updateSettings = useUpdateUserSettings();
    const regionId = useId();
    const [archivedOpen, setArchivedOpen] = useState(false);

    // OPT-IN: absent means off. Capture also needs memory, so with memory off the switch can only be turned off.
    const enabled = userSettings?.learnedSkillsEnabled === true;
    const memoryEnabled = userSettings?.memoryEnabled ?? false;

    // The list is bounded by the server (every active and archived row the caps allow, at most 300) and has no cursor.
    const active = useQuery(crpc.skills.learned_functions.listLearnedSkills.queryOptions({ status: "active" }));
    const archived = useQuery({ ...crpc.skills.learned_functions.listLearnedSkills.queryOptions({ status: "archived" }), enabled: archivedOpen });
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

    const refresh = () => {
        void queryClient.invalidateQueries({ queryKey: crpc.skills.learned_functions.listLearnedSkills.queryKey({ status: "active" }) });
        void queryClient.invalidateQueries({ queryKey: crpc.skills.learned_functions.listLearnedSkills.queryKey({ status: "archived" }) });
    };

    const update = useMutation(crpc.skills.learned_functions.updateLearnedSkill.mutationOptions());
    const archive = useMutation(crpc.skills.learned_functions.archiveLearnedSkill.mutationOptions());
    const bringBack = useMutation(crpc.skills.learned_functions.bringBackLearnedSkill.mutationOptions());
    const remove = useMutation(crpc.skills.learned_functions.deleteLearnedSkill.mutationOptions());
    const busy = update.isPending || archive.isPending || bringBack.isPending || remove.isPending;

    // Resolves true when the change went through; a refusal (a cap, a lock) shows the server's own message.
    const settle = async (change: Promise<unknown>, done: string, failed: string): Promise<boolean> =>
        await change
            .then(() => {
                refresh();
                toast.success(done);

                return true;
            })
            .catch((error: unknown) => {
                toast.error(messageOf(error, failed));

                return false;
            });

    const actions: RowActions = {
        busy,
        onArchive: async (id) => await settle(archive.mutateAsync({ id }), t`Procedure archived`, t`Failed to archive procedure`),
        onBringBack: async (id) => await settle(bringBack.mutateAsync({ id }), t`Procedure brought back`, t`Failed to bring back procedure`),
        onDelete: async (id) => await settle(remove.mutateAsync({ id }), t`Procedure deleted`, t`Failed to delete procedure`),
        onSave: async (id, fields) => await settle(update.mutateAsync({ id, ...fields }), t`Procedure saved and locked`, t`Failed to save procedure`),
    };

    const toggle = (checked: boolean) => {
        updateSettings
            .updateLatest(() => {
                return { learnedSkillsEnabled: checked };
            })
            .then(() => {
                toast.success(checked ? t`Learned procedures enabled` : t`Learned procedures disabled`);

                return undefined;
            })
            .catch((error: unknown) => {
                // Turning it on from an impersonated or grant session is refused with the server's own message.
                toast.error(messageOf(error, t`Failed to update setting`));
            });
    };

    const hasRows = (active.data?.length ?? 0) > 0;
    const captureOff = !enabled || !memoryEnabled;
    const listProps = { ...actions, botNames, projectNames };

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
                        disabled={userSettings === undefined || (!memoryEnabled && !enabled)}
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
                {captureOff && hasRows && (
                    <p className="text-muted-foreground text-xs" role="status">
                        {t`Capture is off; your saved procedures stay.`}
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
                        <ProcedureGroups archived={false} groups={activeGroups} {...listProps} />
                    </div>
                )}
            </div>

            <section className="border-border/50 space-y-2 border-t py-3">
                <Button
                    aria-controls={regionId}
                    aria-expanded={archivedOpen}
                    className={`w-full justify-between ${TOUCH_TARGET}`}
                    onClick={() => setArchivedOpen((previous) => !previous)}
                    size="sm"
                    variant="ghost"
                >
                    {t`Archived procedures`}
                    <ChevronDownIcon aria-hidden="true" className={archivedOpen ? "h-4 w-4 rotate-180" : "h-4 w-4"} />
                </Button>
                {archivedOpen && (
                    <div className="space-y-3" id={regionId}>
                        <p className="text-muted-foreground text-xs">{t`Procedures you archived, or that were archived to make room. Bring one back to use it again.`}</p>
                        <LoadState failed={archived.isError} onRetry={async () => await archived.refetch()} pending={archived.isPending} />
                        {archived.isSuccess && archivedGroups.length === 0 && <p className="text-muted-foreground text-xs">{t`No archived procedures.`}</p>}
                        <div className="-mx-2 max-h-96 space-y-3 overflow-y-auto px-2">
                            <ProcedureGroups archived groups={archivedGroups} {...listProps} />
                        </div>
                    </div>
                )}
            </section>
        </SettingsCard>
    );
};

export default LearnedProceduresSettings;

"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@neore/ui/components/empty";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import { KanbanIcon, ListChecksIcon, ListIcon, PlusIcon, TargetIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import useInviteOnly from "@/features/auth/hooks/use-invite-only";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useCRPC } from "@/lib/lunora/crpc";

import useTaskNotifications from "../hooks/use-task-notifications";
import type { BoardGoal, BoardTask, GoalFormValues, TaskFormValues } from "../lib/task-board";
import { groupByStatus, isInFlight, STATUS_ORDER, titleFromText } from "../lib/task-board";
import { readTaskHandOff, signUpForTaskHref, takeTaskHandOff } from "../lib/task-hand-off";
import GoalFormDialog from "./goal-form-dialog";
import GoalList from "./goal-list";
import TaskCard from "./task-card";
import TaskDetailDialog from "./task-detail-dialog";
import TaskFormDialog from "./task-form-dialog";
import { TaskStatusIcon, useTaskStatusLabels } from "./task-status";
import TaskSuggestions from "./task-suggestions";

type PendingDelete = { goal: BoardGoal; kind: "goal" } | { kind: "task"; task: BoardTask };

/**
 * The /tasks page: goals with derived progress, and the tasks as a board (one
 * column per status) or a list. Tasks awaiting review sort first everywhere,
 * since they are the only state that waits on the user.
 */
/** How often the board re-reads while a task is queued or running. */
const BOARD_POLL_MS = 3000;

interface TasksPageProps {
    /** Shows the details of a task, or none: the page's address says which, so a notice can link to one. */
    onOpenTask: (taskId: string | undefined) => void;
    openTaskId: string | undefined;
}

const TasksPage = ({ onOpenTask, openTaskId }: TasksPageProps) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const headingId = useId();
    const titleRef = useRef<HTMLHeadingElement>(null);
    const statusLabels = useTaskStatusLabels();

    const queryClient = useQueryClient();
    const boardQuery = crpc.tasks.functions.getTaskBoard.queryOptions({});

    // The board is a live query: task writes, including a run's server-side
    // status changes, push into it. The invalidations after each mutation and
    // the poll while a run is in flight are the fallback for when the
    // subscription is unavailable; while it is open they are answered from it
    // without an RPC.
    const { data: board, isLoading } = useQuery({
        ...boardQuery,
        refetchInterval: (query) => (query.state.data?.tasks.some((task) => isInFlight(task.status)) ? BOARD_POLL_MS : false),
    });
    const refreshBoard = {
        onSettled: async () => {
            await queryClient.invalidateQueries({ queryKey: boardQuery.queryKey });
        },
    };
    const { data: skills = [] } = useQuery(crpc.tasks.functions.listTaskSkillOptions.queryOptions({}));

    const [view, setView] = useState<"board" | "list">("board");
    const [selectedGoalId, setSelectedGoalId] = useState<Id<"goals"> | null>(null);
    const [taskDialog, setTaskDialog] = useState<{ open: boolean; prefill?: Partial<TaskFormValues>; task: BoardTask | null }>({ open: false, task: null });
    const [goalDialog, setGoalDialog] = useState<{ goal: BoardGoal | null; open: boolean }>({ goal: null, open: false });
    const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
    const [busyTaskId, setBusyTaskId] = useState<Id<"tasks"> | null>(null);

    const { isAnonymous, user } = useIsAnonymous();
    const { signUpHref } = useInviteOnly();
    const [waitsForAccount, setWaitsForAccount] = useState(false);
    const hasSession = user !== undefined;

    // A task described on the main page. A guest cannot save one, so theirs stays until they have an account.
    useEffect(() => {
        if (!hasSession) {
            return;
        }

        if (isAnonymous) {
            setWaitsForAccount(readTaskHandOff() !== undefined);

            return;
        }

        const handOff = takeTaskHandOff();

        setWaitsForAccount(false);

        if (handOff) {
            const { composerText, setComposerText } = useChatUIStore.getState();

            // It is a task now, not the draft of their next chat.
            if (composerText === handOff.instructions) {
                setComposerText("");
            }

            setTaskDialog({ open: true, prefill: { ...handOff, title: titleFromText(handOff.instructions) }, task: null });
        }
    }, [hasSession, isAnonymous]);

    const createTask = useMutation(crpc.tasks.functions.createTask.mutationOptions(refreshBoard));
    const updateTask = useMutation(crpc.tasks.functions.updateTask.mutationOptions(refreshBoard));
    const deleteTask = useMutation(crpc.tasks.functions.deleteTask.mutationOptions(refreshBoard));
    const runTask = useMutation(crpc.tasks.functions.runTask.mutationOptions(refreshBoard));
    const cancelTask = useMutation(crpc.tasks.functions.cancelTask.mutationOptions(refreshBoard));
    const createGoal = useMutation(crpc.tasks.functions.createGoal.mutationOptions(refreshBoard));
    const updateGoal = useMutation(crpc.tasks.functions.updateGoal.mutationOptions(refreshBoard));
    const deleteGoal = useMutation(crpc.tasks.functions.deleteGoal.mutationOptions(refreshBoard));

    const tasks = board?.tasks;
    const goals = useMemo(() => board?.goals ?? [], [board?.goals]);
    const allTasks = useMemo(() => tasks ?? [], [tasks]);

    useTaskNotifications(tasks, onOpenTask);

    const titleById = useMemo(() => new Map(allTasks.map((task) => [task._id as string, task.title])), [allTasks]);
    const goalTitleById = useMemo(() => new Map(goals.map((goal) => [goal._id as string, goal.title])), [goals]);
    const skillNameById = useMemo(() => new Map(skills.map((skill) => [skill._id as string, `/${skill.slug}`])), [skills]);

    const visibleTasks = useMemo(() => (selectedGoalId ? allTasks.filter((task) => task.goalId === selectedGoalId) : allTasks), [allTasks, selectedGoalId]);
    const grouped = useMemo(() => groupByStatus(visibleTasks), [visibleTasks]);
    const openTask = allTasks.find((task) => task._id === openTaskId) ?? null;
    const reviewCount = grouped.get("needs_review")?.length ?? 0;
    let deleteTitle = "";

    if (pendingDelete) {
        deleteTitle = pendingDelete.kind === "goal" ? pendingDelete.goal.title : pendingDelete.task.title;
    }

    const act = useCallback(
        async (taskId: Id<"tasks">, run: () => Promise<unknown>, failure: string) => {
            setBusyTaskId(taskId);

            try {
                await run();
            } catch (error) {
                toast.error(error instanceof Error && error.message ? error.message : failure);
            } finally {
                setBusyTaskId(null);
            }
            // The setter is stable; listed because the compiler infers it as a dependency.
        },
        [setBusyTaskId],
    );

    const handleRun = (task: BoardTask) =>
        act(
            task._id,
            async () => {
                const { status } = await runTask.mutateAsync({ taskId: task._id });

                if (status === "blocked") {
                    toast.info(t`"${task.title}" will start once its dependencies are done`);
                }
            },
            t`Failed to start the task`,
        );

    const handleCancel = (task: BoardTask) => act(task._id, async () => await cancelTask.mutateAsync({ taskId: task._id }), t`Failed to cancel the task`);

    const confirmDelete = async () => {
        if (!pendingDelete) {
            return;
        }

        try {
            if (pendingDelete.kind === "task") {
                await deleteTask.mutateAsync({ taskId: pendingDelete.task._id });

                if (openTaskId === pendingDelete.task._id) {
                    onOpenTask(undefined);
                }
            } else {
                await deleteGoal.mutateAsync({ goalId: pendingDelete.goal._id });

                if (selectedGoalId === pendingDelete.goal._id) {
                    setSelectedGoalId(null);
                }
            }

            setPendingDelete(null);
        } catch (error) {
            toast.error(error instanceof Error && error.message ? error.message : t`Failed to delete`);
        }
    };

    const submitGoal = async (values: GoalFormValues, revision?: string) => {
        const payload = {
            description: values.description.trim() || undefined,
            successCriteria: values.successCriteria.trim() || undefined,
            title: values.title.trim(),
        };

        if (goalDialog.goal) {
            await updateGoal.mutateAsync({ ...payload, goalId: goalDialog.goal._id, revision, status: values.status });
        } else {
            await createGoal.mutateAsync(payload);
        }
    };

    const renderCard = (task: BoardTask, showStatus: boolean) => (
        <TaskCard
            dependencyTitles={task.dependsOn.map((id) => titleById.get(id) ?? t`(deleted task)`)}
            goalTitle={selectedGoalId || !task.goalId ? undefined : goalTitleById.get(task.goalId)}
            isBusy={busyTaskId === task._id}
            onCancel={() => handleCancel(task)}
            onDelete={() => setPendingDelete({ kind: "task", task })}
            onEdit={() => setTaskDialog({ open: true, task })}
            onOpen={() => onOpenTask(task._id)}
            onRun={() => handleRun(task)}
            parentTitle={task.parentTaskId ? titleById.get(task.parentTaskId) : undefined}
            showStatus={showStatus}
            skillName={task.skillId ? (skillNameById.get(task.skillId) ?? t`(unavailable skill)`) : undefined}
            task={task}
        />
    );

    return (
        <div className="mx-auto max-w-7xl space-y-8">
            <header className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1">
                    <h1
                        className="focus:ring-ring/30 text-xl font-semibold tracking-tight outline-none focus:ring-[2px]"
                        id={headingId}
                        ref={titleRef}
                        tabIndex={-1}
                    >
                        {t`Tasks`}
                    </h1>
                    <p className="text-muted-foreground text-sm">
                        {t`Agents work your tasks on their own. A verifier checks each result against its success criteria, and anything it will not pass comes back to you. What an agent did on your own computer, you check yourself.`}
                    </p>
                </div>
                <div className="flex gap-2">
                    <Button onClick={() => setGoalDialog({ goal: null, open: true })} variant="outline">
                        <TargetIcon aria-hidden />
                        {t`New goal`}
                    </Button>
                    <Button onClick={() => setTaskDialog({ open: true, task: null })}>
                        <PlusIcon aria-hidden />
                        {t`New task`}
                    </Button>
                </div>
            </header>

            {waitsForAccount && (
                <Alert>
                    <AlertTitle>{t`Your task is waiting`}</AlertTitle>
                    <AlertDescription>
                        <p>
                            {t`A task needs an account.`}{" "}
                            <a className="text-foreground underline underline-offset-4" href={signUpForTaskHref(signUpHref)}>
                                {t`Continue, and it opens here ready to save`}
                            </a>
                        </p>
                    </AlertDescription>
                </Alert>
            )}

            <TaskSuggestions fallbackFocus={titleRef} />

            {isLoading && (
                <p className="text-muted-foreground text-sm" role="status">
                    {t`Loading tasks…`}
                </p>
            )}

            {/* Announces the one state that needs the user; the count is live. */}
            <p className="sr-only" role="status">
                {reviewCount > 0 ? t`${reviewCount} tasks need your review` : ""}
            </p>

            {goals.length > 0 && (
                <section aria-labelledby={`${headingId}-goals`} className="space-y-3">
                    <h2 className="text-sm font-semibold" id={`${headingId}-goals`}>
                        {t`Goals`}
                    </h2>
                    <GoalList
                        goals={goals}
                        onDelete={(goal) => setPendingDelete({ goal, kind: "goal" })}
                        onEdit={(goal) => setGoalDialog({ goal, open: true })}
                        onSelect={setSelectedGoalId}
                        selectedGoalId={selectedGoalId}
                    />
                </section>
            )}

            {board && allTasks.length === 0 ? (
                <Empty className="surface-raised py-16">
                    <EmptyHeader>
                        <EmptyMedia variant="icon">
                            <ListChecksIcon aria-hidden />
                        </EmptyMedia>
                        <EmptyTitle>{t`No tasks yet`}</EmptyTitle>
                        <EmptyDescription>{t`Create a task, give it success criteria, and run it. You can chain tasks with dependencies and repeat them on a schedule.`}</EmptyDescription>
                    </EmptyHeader>
                </Empty>
            ) : (
                board && (
                    <section aria-labelledby={`${headingId}-tasks`} className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h2 className="text-sm font-semibold" id={`${headingId}-tasks`}>
                                {selectedGoalId ? t`Tasks for ${goalTitleById.get(selectedGoalId) ?? ""}` : t`All tasks`}
                            </h2>
                        </div>
                        <Tabs onValueChange={(value) => setView(value === "list" ? "list" : "board")} value={view}>
                            <TabsList aria-label={t`Task views`}>
                                <TabsTrigger value="board">
                                    <KanbanIcon aria-hidden />
                                    {t`Board`}
                                </TabsTrigger>
                                <TabsTrigger value="list">
                                    <ListIcon aria-hidden />
                                    {t`List`}
                                </TabsTrigger>
                            </TabsList>

                            <TabsContent className="pt-4" value="board">
                                <div className="flex gap-3 overflow-x-auto pb-2">
                                    {STATUS_ORDER.map((status) => {
                                        const column = grouped.get(status) ?? [];
                                        const columnId = `${headingId}-${status}`;

                                        return (
                                            <section aria-labelledby={columnId} className="surface-well w-72 shrink-0 space-y-2 rounded-xl p-2" key={status}>
                                                <h3 className="flex items-center gap-2 px-1 text-xs font-medium" id={columnId}>
                                                    <TaskStatusIcon status={status} />
                                                    {statusLabels[status]}
                                                    <span className="text-muted-foreground ml-auto tabular-nums">{column.length}</span>
                                                </h3>
                                                {column.length > 0 && (
                                                    <ul className="space-y-2">
                                                        {column.map((task) => (
                                                            <li key={task._id}>{renderCard(task, false)}</li>
                                                        ))}
                                                    </ul>
                                                )}
                                            </section>
                                        );
                                    })}
                                </div>
                            </TabsContent>

                            <TabsContent className="pt-4" value="list">
                                <ul className="space-y-2">
                                    {STATUS_ORDER.flatMap((status) => grouped.get(status) ?? []).map((task) => (
                                        <li key={task._id}>{renderCard(task, true)}</li>
                                    ))}
                                </ul>
                            </TabsContent>
                        </Tabs>
                    </section>
                )
            )}

            <TaskFormDialog
                defaultGoalId={selectedGoalId}
                editingTask={taskDialog.task}
                goals={goals}
                onClose={() => setTaskDialog({ open: false, task: null })}
                onSubmit={async (payload) => {
                    if (taskDialog.task) {
                        await updateTask.mutateAsync({ ...payload, taskId: taskDialog.task._id });
                    } else {
                        await createTask.mutateAsync(payload);
                    }
                }}
                open={taskDialog.open}
                prefill={taskDialog.prefill}
                tasks={allTasks}
            />

            <GoalFormDialog
                editingGoal={goalDialog.goal}
                goals={board?.goals}
                onClose={() => setGoalDialog({ goal: null, open: false })}
                onSubmit={submitGoal}
                open={goalDialog.open}
            />

            <TaskDetailDialog onClose={() => onOpenTask(undefined)} task={openTask} />

            <ConfirmDialog
                confirmLabel={t`Delete`}
                description={
                    pendingDelete?.kind === "goal"
                        ? t`The goal is removed; its tasks stay, without a goal.`
                        : t`The task and its run history are removed. Tasks that depend on it stop waiting for it.`
                }
                destructive
                loading={deleteTask.isPending || deleteGoal.isPending}
                onConfirm={() => confirmDelete()}
                onOpenChange={(open) => !open && setPendingDelete(null)}
                open={pendingDelete !== null}
                title={pendingDelete?.kind === "goal" ? t`Delete goal "${deleteTitle}"?` : t`Delete task "${deleteTitle}"?`}
            />
        </div>
    );
};

export default TasksPage;

"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { isValidCronExpression } from "@neore/backend/triggers/cron";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { StatusMessage } from "@neore/ui/components/status-message";
import { Textarea } from "@neore/ui/components/textarea";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import { useQuery } from "@tanstack/react-query";
import type { RefObject } from "react";
import { useId, useMemo, useState } from "react";
import { useMediaMatch } from "rooks";
import { toast } from "sonner";

import { findModelById } from "@/components/model-picker/utilities";
import { ReasoningEffortSelector } from "@/features/chat/model-settings/reasoning-effort-selector";
import { nextFiring } from "@/features/chat/thread/follow-up-schedule";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";
import ComputerObstacleNote from "@/features/devices/components/computer-obstacle-note";
import ComputerPlaceFields from "@/features/devices/components/computer-place-fields";
import { useComputerPlaces } from "@/features/devices/hooks/use-computer-places";
import { useModalState } from "@/features/layout/hooks/use-ui-state";
import ProjectRepoPicker from "@/features/projects/components/project-repo-picker";
import PromptModelSelector from "@/features/prompts/components/prompt-model-selector";
import DeliverToSelect from "@/features/settings/components/chat/deliver-to-select";
import PrecheckFields from "@/features/settings/components/chat/precheck-fields";
import ScheduleZoneField from "@/features/time-zone/components/schedule-zone-field";
import { usePersonZone } from "@/features/time-zone/hooks/use-person-zone";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import { useCRPC } from "@/lib/lunora/crpc";

import useNewerVersion from "../hooks/use-newer-version";
import useTaskProjects from "../hooks/use-task-projects";
import { isChangedRefusal } from "../lib/newer-version";
import type { BoardGoal, BoardTask, SchedulePresetKey, TaskAssignee, TaskFormErrorKey, TaskFormValues, TaskRunDestination } from "../lib/task-board";
import {
    CRITERIA_MAX,
    effortAppliesTo,
    exceedsInstructionsLimit,
    getTaskFormDefaults,
    INSTRUCTIONS_MAX,
    isCloudAgent,
    isRepeating,
    limitsAnything,
    MAX_REPAIR_ROUNDS,
    presetForCron,
    REPEAT_CHOICES,
    RUN_DESTINATIONS,
    SCHEDULE_PRESETS,
    selectableRelatives,
    TITLE_MAX,
    toTaskPayload,
    validateTaskForm,
    workerOf,
    workerOfAssignee,
    WORKERS,
} from "../lib/task-board";
import { DEFAULT_WAIT_MINUTES, MIN_WAIT_MINUTES } from "../lib/wait-after-run";
import InstructionsLimitNote from "./instructions-limit-note";
import ScheduleFields from "./schedule-fields";
import TaskChangedNote from "./task-changed-note";
import TaskComputerNotes from "./task-computer-notes";
import TaskScopeFields from "./task-scope-fields";
import WaitAfterRunField from "./wait-after-run-field";

const NONE = "__none__";

type TaskSubmission = ReturnType<typeof toTaskPayload> & { revision?: string };

interface TaskFormDialogProps {
    /** Pre-selects this goal for a new task. */
    defaultGoalId?: Id<"goals"> | null;
    editingTask?: BoardTask | null;
    /** Where focus returns when the form closes, for a form opened without a trigger of its own. */
    finalFocus?: RefObject<HTMLElement | null>;
    goals: ReadonlyArray<BoardGoal>;
    /** Why the prefill left something out (the project, the repository): shown beside the project field while that prefill is in use. */
    notice?: string;
    onClose: () => void;
    /** `revision` names the version of the task the edit was made on. */
    onSubmit: (payload: TaskSubmission) => Promise<void>;
    open: boolean;
    /** Values a new task starts with, over the defaults (a task started from a chat draft). */
    prefill?: Partial<TaskFormValues>;
    tasks: ReadonlyArray<BoardTask>;
}

/** Sends the task. One that follows the person's zone needs one saved first (`usePersonZone`). A module-level helper: the compiler bails on a condition in `try`. */
const submitTask = async (
    payload: TaskSubmission,
    { ensureSaved, onSubmit }: Pick<TaskFormDialogProps, "onSubmit"> & { ensureSaved: () => Promise<void> },
): Promise<void> => {
    if (payload.timezoneMode === "follow") {
        await ensureSaved();
    }

    await onSubmit(payload);
};

type BodyProps = Omit<TaskFormDialogProps, "open">;

const presetOf = ({ cronExpression, waitAfterRunMinutes }: TaskFormValues): SchedulePresetKey =>
    waitAfterRunMinutes === undefined ? presetForCron(cronExpression) : "afterRun";

const TaskFormDialogBody = ({ defaultGoalId, editingTask, finalFocus, goals, notice, onClose, onSubmit, prefill, tasks }: BodyProps) => {
    const { t } = useLingui();
    const { requestNoun } = useRequestWords();
    const crpc = useCRPC();
    const baseId = useId();
    const personZone = usePersonZone();
    // The preview is worked out from when the form opened: it says which day and hour, not a countdown.
    const [openedAt] = useState(() => Date.now());
    const [values, setValues] = useState<TaskFormValues>(() => getTaskFormDefaults(editingTask, personZone.zone, defaultGoalId, prefill));
    const [preset, setPreset] = useState<SchedulePresetKey>(() => presetOf(values));
    // The schedule's fields keep what is being typed: another version starts them anew.
    const [shown, setShown] = useState(0);
    // A text over the limit (a long chat draft) shows its error on open: it is never cut, and the person sees at once why it cannot be saved.
    const [submitted, setSubmitted] = useState(() => exceedsInstructionsLimit(prefill?.instructions));
    const [isSubmitting, setIsSubmitting] = useState(false);
    // A tool typed into the limits and not added yet: saving would drop it without a word.
    const [hasPendingTool, setHasPendingTool] = useState(false);
    // The destination is saved by its own control, not with the form: this keeps what it saved, as the task row opened here is a snapshot.
    const [deliverTo, setDeliverTo] = useState(editingTask?.deliverTo ?? null);

    const { data: skills = [], isError: skillsFailed, isPending: skillsLoading } = useQuery(crpc.tasks.functions.listTaskSkillOptions.queryOptions({}));
    const {
        failed: projectsFailed,
        hasMore: hasMoreProjects,
        isLoadingMore: isLoadingMoreProjects,
        loadMore: loadMoreProjects,
        projects,
        readableProjects,
        retry: retryProjects,
    } = useTaskProjects(values.projectId);
    const models = useFeatureFlaggedModels();
    const selectedModel = findModelById(models, values.model);
    // Whether an effort is kept on save is decided by the entry under the exact saved id: a retired id has none, so its saved
    // effort stands (an unrelated edit must not erase it), as it did before the alias lookup.
    const exactModel = models.find((entry) => entry.id === values.model);

    const errors = validateTaskForm(values);
    const hasErrors = Object.keys(errors).length > 0;
    const relatives = useMemo(() => selectableRelatives(tasks, editingTask?._id), [tasks, editingTask?._id]);

    const {
        base,
        changed,
        showNewer,
        shown: shownVersion,
        switchVersion,
    } = useNewerVersion({
        latest: editingTask ? tasks.find((task) => task._id === editingTask._id) : undefined,
        opened: editingTask,
        show: (next: TaskFormValues) => {
            setValues(next);
            setPreset(presetOf(next));
            setShown((count) => count + 1);
        },
        toValues: (task: BoardTask) => getTaskFormDefaults(task, personZone.zone),
        values,
    });

    const messageFor = (key: TaskFormErrorKey | undefined): string | undefined => {
        switch (key) {
            case "computerRequired": {
                return t`Choose an agent on one of your computers`;
            }
            case "criteriaTooLong": {
                return t`Success criteria must be ${CRITERIA_MAX} characters or less`;
            }
            case "cronInvalid": {
                return t`Use five cron fields, e.g. "0 9 * * 1" for Mondays at 09:00`;
            }
            case "instructionsRequired": {
                return t`Instructions are required`;
            }
            case "instructionsTooLong": {
                return t`Instructions must be ${INSTRUCTIONS_MAX} characters or less`;
            }
            case "precheckIncomplete": {
                return t`Fill in every source to check first, or turn the check off`;
            }
            case "repoInvalid": {
                return t`Use an https:// git URL or GitHub owner/repo`;
            }
            case "repoRequired": {
                return t`A coding agent needs a repository to work on`;
            }
            case "timezoneUnknown": {
                // The zone field says it, beside the input.
                return undefined;
            }
            case "titleRequired": {
                return t`Title is required`;
            }
            case "titleTooLong": {
                return t`Title must be ${TITLE_MAX} characters or less`;
            }
            case "waitInvalid": {
                return t`Enter a whole number, for a wait of ${MIN_WAIT_MINUTES} minutes to 365 days`;
            }
            default: {
                return undefined;
            }
        }
    };

    const set = <K extends keyof TaskFormValues>(key: K, value: TaskFormValues[K]) =>
        setValues((previous) => {
            return { ...previous, [key]: value };
        });

    // An effort belongs to the model it was set for: a new or cleared model drops it, so no effort the form no
    // longer shows keeps overriding the skill's.
    const setModel = (model: string | undefined) =>
        setValues((previous) => {
            return { ...previous, model, reasoningEffort: model === previous.model ? previous.reasoningEffort : undefined };
        });

    const presetLabels: Record<SchedulePresetKey, string> = {
        afterRun: t`A set time after the last run ends`,
        custom: t`Custom (cron)`,
        daily: t`Every day at 09:00`,
        hourly: t`Every hour`,
        monthly: t`On days of the month`,
        none: t`Does not repeat`,
        weekdays: t`Weekdays at 09:00`,
        weekly: t`Mondays at 09:00`,
        window: t`Every hour in a time window`,
    };

    const assigneeLabels: Record<TaskAssignee, string> = {
        chat: t`Chat agent`,
        claude_code: t`Claude Code (coding agent)`,
        codex: t`OpenAI Codex (coding agent)`,
        computer: t`An agent on my computer`,
    };
    const assigneeHint = (assignee: TaskAssignee): string => {
        switch (assignee) {
            case "chat": {
                return t`The chat agent works the task with its tools, optionally following a skill.`;
            }
            case "computer": {
                return t`A coding agent works the task in a folder on your own computer, also while you are away. Nothing checks the result: you look at the changes yourself.`;
            }
            default: {
                const keyProvider = assignee === "codex" ? "OpenAI" : "Anthropic";

                return t`Runs in a cloud sandbox for up to 20 minutes on your own ${keyProvider} API key (Settings → Provider keys). A private repository needs its host connected in Settings.`;
            }
        }
    };
    const destinationLabels: Record<TaskRunDestination, string> = {
        continue_thread: t`Continue the same chat`,
        fresh_context: t`Same chat, fresh context each run`,
        new_thread: t`A new chat each run`,
    };
    const destinationHints: Record<TaskRunDestination, string> = {
        continue_thread: t`Each run is added to the last run's chat, and the agent sees the earlier runs.`,
        fresh_context: t`Each run is added to the last run's chat after a divider. The history stays, but the agent is not sent earlier runs.`,
        new_thread: t`Each run starts its own chat.`,
    };
    const { isChecked, takesRunSettings } = WORKERS[workerOfAssignee(values.assignee)];
    const isOnComputer = values.assignee === "computer";
    const computers = useComputerPlaces({ choice: values.computer, isWanted: isOnComputer, saved: base?.computerAgent ?? null });
    const { obstacle } = computers;

    // The note belongs to the prefill: once the person picks another project, it no longer describes what the field shows.
    const showNotice = notice !== undefined && values.projectId === (prefill?.projectId ?? "");

    const fieldError = (key: keyof TaskFormValues) => (submitted ? messageFor(errors[key]) : undefined);
    const ids = {
        assignee: `${baseId}-assignee`,
        assigneeHint: `${baseId}-assignee-hint`,
        branch: `${baseId}-branch`,
        criteria: `${baseId}-criteria`,
        cron: `${baseId}-cron`,
        cronError: `${baseId}-cron-error`,
        dependencies: `${baseId}-dependencies`,
        destination: `${baseId}-destination`,
        destinationHint: `${baseId}-destination-hint`,
        goal: `${baseId}-goal`,
        instructions: `${baseId}-instructions`,
        instructionsError: `${baseId}-instructions-error`,
        instructionsLimit: `${baseId}-instructions-limit`,
        projectNotice: `${baseId}-project-notice`,
        model: `${baseId}-model`,
        parent: `${baseId}-parent`,
        project: `${baseId}-project`,
        projectHint: `${baseId}-project-hint`,
        repairs: `${baseId}-repairs`,
        repairsHint: `${baseId}-repairs-hint`,
        repo: `${baseId}-repo`,
        repoError: `${baseId}-repo-error`,
        schedule: `${baseId}-schedule`,
        skill: `${baseId}-skill`,
        title: `${baseId}-title`,
        titleError: `${baseId}-title-error`,
        obstacle: `${baseId}-obstacle`,
    };

    const handleSubmit = async () => {
        setSubmitted(true);

        if (hasErrors) {
            return;
        }

        if (hasPendingTool && takesRunSettings) {
            toast.error(t`Add the tool you typed, or clear the field, before saving.`);

            return;
        }

        setIsSubmitting(true);

        try {
            await submitTask(
                {
                    ...toTaskPayload(values, { effortApplies: effortAppliesTo(values.model, exactModel), saved: base }),
                    ...(base?.revision !== undefined && { revision: base.revision }),
                },
                { ensureSaved: personZone.ensureSaved, onSubmit },
            );
            onClose();
        } catch (error) {
            if (isChangedRefusal(error)) {
                toast.error(t`Not saved: this task was changed since you opened it.`);
            } else {
                toast.error(error instanceof Error && error.message ? error.message : t`Failed to save task`);
            }
        } finally {
            setIsSubmitting(false);
        }
    };

    const titleError = fieldError("title");
    const instructionsError = fieldError("instructions");
    const cronError = fieldError("cronExpression");
    const repoError = fieldError("repoUrl");

    const pausedReason = base?.schedulePausedByPerson ? t`You paused this schedule.` : (base?.schedulePausedReason ?? undefined);

    return (
        <DialogContent className="max-w-2xl" finalFocus={finalFocus}>
            <DialogHeader>
                <DialogTitle>{editingTask ? t`Edit task` : t`New task`}</DialogTitle>
                <DialogDescription>
                    {isChecked
                        ? t`An agent works the task on its own, then a verifier checks the result against your success criteria.`
                        : t`An agent works the task on your computer. You look at the result yourself.`}
                </DialogDescription>
            </DialogHeader>
            <form
                autoComplete="off"
                className="contents"
                noValidate
                onSubmit={(event) => {
                    event.preventDefault();
                    void handleSubmit();
                }}
            >
                {editingTask && (
                    <TaskChangedNote
                        changed={changed}
                        onShowNewer={showNewer}
                        onSwitch={switchVersion}
                        pausedReason={preset === "none" ? undefined : pausedReason}
                        shown={shownVersion}
                        subject="task"
                    />
                )}
                <DialogPanel className="max-h-[65vh] min-h-0 flex-1 overflow-y-auto">
                    <div className="divide-border/50 divide-y *:py-3 *:first:pt-0 *:last:pb-0">
                        <div className="space-y-2">
                            <Label htmlFor={ids.title}>{t`Title`}</Label>
                            <Input
                                aria-describedby={titleError ? ids.titleError : undefined}
                                aria-invalid={!!titleError}
                                id={ids.title}
                                maxLength={TITLE_MAX}
                                onChange={(event) => set("title", event.target.value)}
                                required
                                value={values.title}
                            />
                            {titleError && (
                                <p className="text-destructive text-xs" id={ids.titleError}>
                                    {titleError}
                                </p>
                            )}
                        </div>

                        <div className="space-y-2">
                            <Label htmlFor={ids.instructions}>{t`Instructions`}</Label>
                            <Textarea
                                aria-describedby={
                                    [
                                        instructionsError ? ids.instructionsError : undefined,
                                        exceedsInstructionsLimit(values.instructions) ? ids.instructionsLimit : undefined,
                                    ]
                                        .filter(Boolean)
                                        .join(" ") || undefined
                                }
                                aria-invalid={!!instructionsError || exceedsInstructionsLimit(values.instructions)}
                                className="min-h-28"
                                id={ids.instructions}
                                onChange={(event) => set("instructions", event.target.value)}
                                placeholder={t`What should the agent do?`}
                                required
                                value={values.instructions}
                            />
                            {instructionsError && (
                                <p className="text-destructive text-xs" id={ids.instructionsError}>
                                    {instructionsError}
                                </p>
                            )}
                            <InstructionsLimitNote id={ids.instructionsLimit} instructions={values.instructions} />
                        </div>

                        <div className="space-y-2">
                            <Label htmlFor={ids.criteria}>{t`Success criteria`}</Label>
                            <Textarea
                                aria-describedby={`${ids.criteria}-hint`}
                                id={ids.criteria}
                                onChange={(event) => set("successCriteria", event.target.value)}
                                placeholder={t`e.g. Lists at least five sources, each with a link`}
                                value={values.successCriteria}
                            />
                            <p className="text-muted-foreground text-xs" id={`${ids.criteria}-hint`}>
                                {fieldError("successCriteria") ??
                                    (isChecked
                                        ? t`The verifier passes the result only if every criterion is met.`
                                        : t`The agent is told them. Nothing checks that they are met.`)}
                            </p>
                        </div>

                        {/* Outside the project block, which is hidden for a coding agent: the reason shows for every assignee while the prefill is in use. */}
                        {showNotice && (
                            <p className="text-muted-foreground text-xs" id={ids.projectNotice}>
                                {notice}
                            </p>
                        )}

                        <div className="space-y-2">
                            <Label id={ids.assignee}>{t`Assigned to`}</Label>
                            <Select
                                items={(Object.keys(assigneeLabels) as TaskAssignee[]).map((key) => {
                                    return { label: assigneeLabels[key], value: key };
                                })}
                                onValueChange={(value) => set("assignee", (value ?? "chat") as TaskAssignee)}
                                value={values.assignee}
                            >
                                <SelectTrigger
                                    aria-describedby={showNotice ? `${ids.assigneeHint} ${ids.projectNotice}` : ids.assigneeHint}
                                    aria-labelledby={ids.assignee}
                                >
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {(Object.keys(assigneeLabels) as TaskAssignee[]).map((key) => (
                                        <SelectItem key={key} value={key}>
                                            {assigneeLabels[key]}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            <p className="text-muted-foreground text-xs" id={ids.assigneeHint}>
                                {assigneeHint(values.assignee)}
                            </p>
                        </div>

                        {isOnComputer && (
                            <div className="space-y-3">
                                <ComputerPlaceFields
                                    error={fieldError("computer")}
                                    listed={computers}
                                    onChange={(computer) => set("computer", computer)}
                                    value={values.computer}
                                />
                                <TaskComputerNotes />
                            </div>
                        )}

                        {isCloudAgent(values.assignee) && (
                            <div className="grid gap-4 sm:grid-cols-2">
                                <ProjectRepoPicker
                                    branch={values.branch}
                                    onPick={(repo) => {
                                        setValues((current) => {
                                            return { ...current, branch: repo.defaultBranch ?? "", repoUrl: repo.url };
                                        });
                                    }}
                                    paging={{
                                        failed: projectsFailed,
                                        hasMore: hasMoreProjects,
                                        isLoadingMore: isLoadingMoreProjects,
                                        loadMore: loadMoreProjects,
                                        retry: retryProjects,
                                    }}
                                    projects={readableProjects}
                                    repoUrl={values.repoUrl}
                                />
                                <div className="space-y-2">
                                    <Label htmlFor={ids.repo}>{t`Repository`}</Label>
                                    <Input
                                        aria-describedby={
                                            [repoError ? ids.repoError : undefined, showNotice ? ids.projectNotice : undefined].filter(Boolean).join(" ") ||
                                            undefined
                                        }
                                        aria-invalid={!!repoError}
                                        className="font-mono"
                                        id={ids.repo}
                                        onChange={(event) => set("repoUrl", event.target.value)}
                                        placeholder="owner/repo"
                                        required
                                        value={values.repoUrl}
                                    />
                                    {repoError && (
                                        <p className="text-destructive text-xs" id={ids.repoError}>
                                            {repoError}
                                        </p>
                                    )}
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor={ids.branch}>{t`Branch`}</Label>
                                    <Input
                                        className="font-mono"
                                        id={ids.branch}
                                        onChange={(event) => set("branch", event.target.value)}
                                        placeholder={t`Default branch`}
                                        value={values.branch}
                                    />
                                </div>
                                <Label className="flex cursor-pointer items-center gap-2 font-normal sm:col-span-2">
                                    <Checkbox checked={values.openPr} onCheckedChange={(next) => set("openPr", next === true)} />
                                    {t`Open a ${requestNoun} with the change (needs the repository's host connected)`}
                                </Label>
                            </div>
                        )}

                        <div className="grid gap-4 sm:grid-cols-2">
                            <div className="space-y-2" hidden={!takesRunSettings}>
                                <Label id={ids.skill}>{t`Agent`}</Label>
                                <Select
                                    items={[
                                        { label: t`Default agent`, value: NONE },
                                        ...skills.map((skill) => {
                                            return { label: `/${skill.slug} — ${skill.name}`, value: skill._id as string };
                                        }),
                                    ]}
                                    onValueChange={(value) => set("skillId", !value || value === NONE ? "" : (String(value) as Id<"skills">))}
                                    value={values.skillId || NONE}
                                >
                                    <SelectTrigger aria-labelledby={ids.skill}>
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={NONE}>{t`Default agent`}</SelectItem>
                                        {skills.map((skill) => (
                                            <SelectItem key={skill._id} value={skill._id}>
                                                {`/${skill.slug} — ${skill.name}`}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>

                            <div className="space-y-2">
                                <Label id={ids.goal}>{t`Goal`}</Label>
                                <Select
                                    items={[
                                        { label: t`No goal`, value: NONE },
                                        ...goals.map((goal) => {
                                            return { label: goal.title, value: goal._id as string };
                                        }),
                                    ]}
                                    onValueChange={(value) => set("goalId", !value || value === NONE ? "" : (String(value) as Id<"goals">))}
                                    value={values.goalId || NONE}
                                >
                                    <SelectTrigger aria-labelledby={ids.goal}>
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={NONE}>{t`No goal`}</SelectItem>
                                        {goals.map((goal) => (
                                            <SelectItem key={goal._id} value={goal._id}>
                                                {goal.title}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>

                        <div aria-labelledby={ids.model} className="space-y-2" hidden={!takesRunSettings} role="group">
                            <Label id={ids.model}>{t`Model`}</Label>
                            <PromptModelSelector onChange={(model) => setModel(model)} value={values.model} />
                            <div className="flex items-center justify-between gap-2">
                                <p className="text-muted-foreground text-xs">{t`Optional. Defaults to the skill's preferred model, then the default model.`}</p>
                                {values.model && (
                                    <Button onClick={() => setModel(undefined)} size="sm" type="button" variant="ghost">
                                        {t`Clear model`}
                                    </Button>
                                )}
                            </div>
                            {selectedModel && (
                                <ReasoningEffortSelector
                                    model={selectedModel}
                                    onChange={(effort) => set("reasoningEffort", effort)}
                                    value={values.reasoningEffort}
                                />
                            )}
                        </div>

                        <div className="space-y-2" hidden={!takesRunSettings}>
                            <Label id={ids.project}>{t`Project`}</Label>
                            <Select
                                items={[
                                    { label: t`No project`, value: NONE },
                                    ...projects.map((project) => {
                                        return { label: project.title, value: project._id as string };
                                    }),
                                ]}
                                onValueChange={(value) => set("projectId", !value || value === NONE ? "" : (String(value) as Id<"projects">))}
                                value={values.projectId || NONE}
                            >
                                <SelectTrigger
                                    aria-describedby={showNotice ? `${ids.projectHint} ${ids.projectNotice}` : ids.projectHint}
                                    aria-labelledby={ids.project}
                                >
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value={NONE}>{t`No project`}</SelectItem>
                                    {projects.map((project) => (
                                        <SelectItem key={project._id} value={project._id}>
                                            {project.title}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            {isLoadingMoreProjects && <p className="text-muted-foreground text-xs">{t`Loading more projects…`}</p>}
                            {projectsFailed && (
                                <p className="text-destructive flex items-center gap-2 text-xs" role="alert">
                                    {t`Could not load more projects.`}
                                    <Button onClick={retryProjects} size="sm" type="button" variant="ghost">
                                        {t`Try again`}
                                    </Button>
                                </p>
                            )}
                            {hasMoreProjects && !isLoadingMoreProjects && (
                                <Button onClick={loadMoreProjects} size="sm" type="button" variant="ghost">
                                    {t`Show more projects`}
                                </Button>
                            )}
                            <p className="text-muted-foreground text-xs" id={ids.projectHint}>
                                {t`A run's chat is filed in this project. Moving the task to another project starts a new chat.`}
                            </p>
                        </div>

                        <StatusMessage className="text-muted-foreground text-xs">
                            {!takesRunSettings &&
                                limitsAnything(values.scope) &&
                                t`A coding agent cannot be held to this task's limits on tools, files and skills. Saving removes them.`}
                        </StatusMessage>
                        {takesRunSettings && (
                            <TaskScopeFields
                                onChange={(scope) => set("scope", scope)}
                                onPendingChange={setHasPendingTool}
                                projectId={values.projectId || undefined}
                                skills={{ hasFailed: skillsFailed, isLoading: skillsLoading, options: skills }}
                                value={values.scope}
                            />
                        )}

                        <div className="space-y-2">
                            <Label id={ids.parent}>{t`Subtask of`}</Label>
                            <Select
                                items={[
                                    { label: t`None (top-level task)`, value: NONE },
                                    ...relatives.map((task) => {
                                        return { label: task.title, value: task._id as string };
                                    }),
                                ]}
                                onValueChange={(value) => set("parentTaskId", !value || value === NONE ? "" : (String(value) as Id<"tasks">))}
                                value={values.parentTaskId || NONE}
                            >
                                <SelectTrigger aria-labelledby={ids.parent}>
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value={NONE}>{t`None (top-level task)`}</SelectItem>
                                    {relatives.map((task) => (
                                        <SelectItem key={task._id} value={task._id}>
                                            {task.title}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>

                        <fieldset className="space-y-2">
                            <legend className="text-sm font-medium" id={ids.dependencies}>
                                {t`Depends on`}
                            </legend>
                            <p className="text-muted-foreground text-xs">{t`The task waits until every selected task is done.`}</p>
                            {relatives.length === 0 ? (
                                <p className="text-muted-foreground text-xs">{t`No other tasks yet.`}</p>
                            ) : (
                                <ul className="border-border max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
                                    {relatives.map((task) => {
                                        const checked = values.dependsOn.includes(task._id);

                                        return (
                                            <li key={task._id}>
                                                <Label className="flex cursor-pointer items-center gap-2 font-normal">
                                                    <Checkbox
                                                        checked={checked}
                                                        onCheckedChange={(next) =>
                                                            set(
                                                                "dependsOn",
                                                                next ? [...values.dependsOn, task._id] : values.dependsOn.filter((id) => id !== task._id),
                                                            )
                                                        }
                                                    />
                                                    <span className="truncate">{task.title}</span>
                                                </Label>
                                            </li>
                                        );
                                    })}
                                </ul>
                            )}
                        </fieldset>

                        <div className="grid gap-4 sm:grid-cols-2">
                            <div className="space-y-2">
                                <Label id={ids.schedule}>{t`Repeat`}</Label>
                                <Select
                                    items={REPEAT_CHOICES.map((key) => {
                                        return { label: presetLabels[key], value: key };
                                    })}
                                    onValueChange={(value) => {
                                        const next = (value ?? "none") as SchedulePresetKey;

                                        setPreset(next);

                                        setValues((previous) => {
                                            const cron = SCHEDULE_PRESETS.find((entry) => entry.key === next)?.cron ?? "";

                                            return {
                                                ...previous,
                                                // Custom starts from the schedule that was chosen before it.
                                                cronExpression: next === "custom" ? previous.cronExpression : cron,
                                                waitAfterRunMinutes: next === "afterRun" ? DEFAULT_WAIT_MINUTES : undefined,
                                            };
                                        });
                                    }}
                                    value={preset}
                                >
                                    <SelectTrigger aria-labelledby={ids.schedule}>
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {REPEAT_CHOICES.map((key) => (
                                            <SelectItem key={key} value={key}>
                                                {presetLabels[key]}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                {preset === "custom" && (
                                    <div className="space-y-1">
                                        <Label className="sr-only" htmlFor={ids.cron}>
                                            {t`Cron expression`}
                                        </Label>
                                        <Input
                                            aria-describedby={cronError ? ids.cronError : undefined}
                                            aria-invalid={!!cronError}
                                            className="font-mono"
                                            id={ids.cron}
                                            onChange={(event) => set("cronExpression", event.target.value)}
                                            placeholder="0 9 * * 1"
                                            value={values.cronExpression}
                                        />
                                        {cronError && (
                                            <p className="text-destructive text-xs" id={ids.cronError}>
                                                {cronError}
                                            </p>
                                        )}
                                    </div>
                                )}
                                {(preset === "monthly" || preset === "window") && (
                                    <ScheduleFields cron={values.cronExpression} key={shown} onChange={(cron) => set("cronExpression", cron)} />
                                )}
                                {preset === "afterRun" && values.waitAfterRunMinutes !== undefined && (
                                    <WaitAfterRunField
                                        error={fieldError("waitAfterRunMinutes")}
                                        key={shown}
                                        minutes={values.waitAfterRunMinutes}
                                        onChange={(minutes) => set("waitAfterRunMinutes", minutes)}
                                    />
                                )}
                                {preset !== "none" && preset !== "afterRun" && (
                                    <ScheduleZoneField
                                        mode={values.timezoneMode}
                                        nextRunIn={(zone) =>
                                            isValidCronExpression(values.cronExpression) ? nextFiring(values.cronExpression, openedAt, zone) : undefined
                                        }
                                        onChange={({ mode, timezone }) =>
                                            setValues((previous) => {
                                                return { ...previous, timezone, timezoneMode: mode };
                                            })
                                        }
                                        personZone={personZone.zone}
                                        timezone={values.timezone}
                                    />
                                )}
                                {preset !== "none" && takesRunSettings && (
                                    <div className="space-y-1">
                                        <Label id={ids.destination}>{t`Where each run goes`}</Label>
                                        <Select
                                            items={RUN_DESTINATIONS.map((destination) => {
                                                return { label: destinationLabels[destination], value: destination };
                                            })}
                                            onValueChange={(value) => set("runDestination", (value ?? "new_thread") as TaskRunDestination)}
                                            value={values.runDestination}
                                        >
                                            <SelectTrigger aria-describedby={ids.destinationHint} aria-labelledby={ids.destination}>
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                {RUN_DESTINATIONS.map((destination) => (
                                                    <SelectItem key={destination} value={destination}>
                                                        {destinationLabels[destination]}
                                                    </SelectItem>
                                                ))}
                                            </SelectContent>
                                        </Select>
                                        <p className="text-muted-foreground text-xs" id={ids.destinationHint}>
                                            {destinationHints[values.runDestination]}
                                        </p>
                                    </div>
                                )}
                            </div>

                            {/* Offered from what is SAVED, not the draft (the server checks the saved task): a recurring task no coding agent works; kept while one has a destination, so it can be seen and cleared. */}
                            {editingTask && ((isRepeating(editingTask) && WORKERS[workerOf(editingTask)].takesRunSettings) || deliverTo !== null) && (
                                <DeliverToSelect kind="task" onSaved={setDeliverTo} taskId={editingTask._id} value={deliverTo} />
                            )}

                            <div className="space-y-2" hidden={!isChecked}>
                                <Label htmlFor={ids.repairs}>{t`Repair rounds`}</Label>
                                <Input
                                    aria-describedby={ids.repairsHint}
                                    id={ids.repairs}
                                    max={MAX_REPAIR_ROUNDS}
                                    min={0}
                                    onChange={(event) => {
                                        const parsed = Number.parseInt(event.target.value, 10);

                                        set("maxRepairRounds", Number.isNaN(parsed) ? 0 : Math.min(Math.max(parsed, 0), MAX_REPAIR_ROUNDS));
                                    }}
                                    type="number"
                                    value={values.maxRepairRounds}
                                />
                                <p className="text-muted-foreground text-xs" id={ids.repairsHint}>
                                    {t`How often the agent retries with the verifier's feedback before asking you to review.`}
                                </p>
                            </div>
                        </div>

                        <StatusMessage className="text-muted-foreground text-xs">
                            {preset !== "none" &&
                                !takesRunSettings &&
                                values.precheck.enabled &&
                                t`A coding agent cannot check pages or chats first: their text must never drive a shell. Saving removes the check.`}
                        </StatusMessage>
                        {preset !== "none" && takesRunSettings && (
                            <div>
                                <PrecheckFields
                                    onChange={(precheck) => set("precheck", precheck)}
                                    precheck={values.precheck}
                                    problem={fieldError("precheck")}
                                    subject="task"
                                />
                            </div>
                        )}
                    </div>
                </DialogPanel>
                <DialogFooter className="border-border/50 border-t" variant="bare">
                    <ComputerObstacleNote id={ids.obstacle} obstacle={obstacle} />
                    <Button onClick={onClose} type="button" variant="outline">
                        {t`Cancel`}
                    </Button>
                    <DialogAction
                        aria-busy={isSubmitting}
                        aria-describedby={obstacle && ids.obstacle}
                        disabled={isSubmitting || obstacle !== undefined}
                        shortcut="mod-enter"
                        type="submit"
                    >
                        {editingTask ? t`Save changes` : t`Create task`}
                    </DialogAction>
                </DialogFooter>
            </form>
        </DialogContent>
    );
};

const TaskFormDialog = ({ open, ...props }: TaskFormDialogProps) => {
    const isMobile = useMediaMatch(MOBILE_BREAKPOINT_QUERY);
    const { isOpen: isSettingsOpen } = useModalState("settings");

    return (
        // The sheet of a phone holds the focus and every tap, so settings opened over it (a link in the form) could not be used. It steps aside for them, and
        // the body, which keeps what was typed, stays mounted.
        <Dialog onOpenChange={(nextOpen) => !nextOpen && props.onClose()} open={open && !(isMobile && isSettingsOpen)}>
            {open && <TaskFormDialogBody key={props.editingTask?._id ?? "new"} {...props} />}
        </Dialog>
    );
};

export default TaskFormDialog;

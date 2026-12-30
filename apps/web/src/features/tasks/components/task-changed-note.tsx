"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useRef } from "react";

import type { GoalFormValues, TaskFormValues } from "../lib/task-board";

type Field = keyof GoalFormValues | keyof TaskFormValues;

interface TaskChangedNoteProps {
    /** The fields another place saved since the version the form stands on. Absent: none did. Empty: only the schedule's pause changed. */
    changed?: ReadonlySet<Field>;
    /** The goal is gone: the form only keeps what was typed. */
    isDeleted?: boolean;
    onShowNewer: () => void;
    onSwitch: () => void;
    /** Why the schedule is paused, in the version the form stands on: saving starts it again. */
    pausedReason?: string;
    /** Which of the two the form shows, once a newer version was brought in and the person's own differs from it. */
    shown?: "newer" | "own";
    subject: "goal" | "task";
}

/** Tells in an open form that the task or goal is another by now, and switches between the newer version and what the person typed. */
const TaskChangedNote = ({ changed, isDeleted = false, onShowNewer, onSwitch, pausedReason, shown, subject }: TaskChangedNoteProps) => {
    const { i18n, t } = useLingui();
    const noteRef = useRef<HTMLDivElement>(null);

    const names: Record<Field, string> = {
        assignee: t`Assigned to`,
        branch: t`Assigned to`,
        computer: t`Assigned to`,
        cronExpression: t`Repeat`,
        dependsOn: t`Depends on`,
        description: t`Description`,
        goalId: t`Goal`,
        instructions: t`Instructions`,
        maxRepairRounds: t`Repair rounds`,
        model: t`Model`,
        openPr: t`Assigned to`,
        parentTaskId: t`Subtask of`,
        precheck: t`Check first`,
        projectId: t`Project`,
        reasoningEffort: t`Model`,
        repoUrl: t`Assigned to`,
        runDestination: t`Where each run goes`,
        scope: t`Limits`,
        skillId: t`Agent`,
        status: t`Status`,
        successCriteria: t`Success criteria`,
        timezone: t`Repeat`,
        timezoneMode: t`Repeat`,
        title: t`Title`,
        waitAfterRunMinutes: t`Repeat`,
    };
    const list = new Intl.ListFormat(i18n.locale).format(new Set([...(changed ?? [])].map((field) => names[field])));
    const isShown = isDeleted || changed !== undefined || shown !== undefined || pausedReason !== undefined;

    return (
        <div className={isShown ? "px-6 pb-3" : undefined} ref={noteRef} role="status" tabIndex={-1}>
            {isShown && (
                <div className="border-warning/40 bg-warning/5 space-y-2 rounded-lg border p-3 text-xs">
                    {isDeleted && (
                        <>
                            <p className="font-medium">{t`This goal was deleted since you opened it`}</p>
                            <p className="text-muted-foreground">{t`It can no longer be saved. What you typed stays here until you close the form, so you can copy it.`}</p>
                        </>
                    )}
                    {changed !== undefined && (
                        <>
                            <p className="font-medium">
                                {subject === "goal" ? t`This goal was changed since you opened it` : t`This task was changed since you opened it`}
                            </p>
                            <p className="text-muted-foreground">
                                {list === ""
                                    ? t`Its schedule was paused or turned back on. Look at the newer version before you save. What you typed is kept.`
                                    : t`Changed: ${list}. Look at the newer version before you save. What you typed is kept.`}
                            </p>
                            <Button
                                onClick={() => {
                                    onShowNewer();
                                    // The button can go with the note; the keyboard stays here.
                                    noteRef.current?.focus();
                                }}
                                size="sm"
                                type="button"
                                variant="outline"
                            >
                                {t`Show the newer version`}
                            </Button>
                        </>
                    )}
                    {changed === undefined && shown !== undefined && (
                        <>
                            <p className="text-muted-foreground">
                                {shown === "newer"
                                    ? t`This is the newer version, without your changes. Saving now leaves them out.`
                                    : t`These are your changes on top of the newer version. Saving keeps both.`}
                            </p>
                            <Button onClick={onSwitch} size="sm" type="button" variant="outline">
                                {shown === "newer" ? t`Put my changes back` : t`Show the newer version`}
                            </Button>
                        </>
                    )}
                    {pausedReason !== undefined && (
                        <p className="text-muted-foreground">{t`The schedule is paused: ${pausedReason} Saving turns it back on.`}</p>
                    )}
                </div>
            )}
        </div>
    );
};

export default TaskChangedNote;

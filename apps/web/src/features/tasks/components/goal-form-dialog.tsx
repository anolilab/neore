"use client";

import { useLingui } from "@lingui/react/macro";
import { getErrorCode } from "@lunora/react";
import { Button } from "@neore/ui/components/button";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Textarea } from "@neore/ui/components/textarea";
import { useId, useState } from "react";
import { toast } from "sonner";

import useNewerVersion from "../hooks/use-newer-version";
import { isChangedRefusal } from "../lib/newer-version";
import type { BoardGoal, GoalFormValues } from "../lib/task-board";
import { CRITERIA_MAX, getGoalFormDefaults, TITLE_MAX } from "../lib/task-board";
import TaskChangedNote from "./task-changed-note";

type GoalStatus = BoardGoal["status"];

interface GoalFormDialogProps {
    editingGoal?: BoardGoal | null;
    /** The goals as they are now; absent while they are not known. */
    goals?: ReadonlyArray<BoardGoal>;
    onClose: () => void;
    /** `revision` names the version of the goal the edit was made on. */
    onSubmit: (values: GoalFormValues, revision?: string) => Promise<void>;
    open: boolean;
}

const GoalFormDialogBody = ({ editingGoal, goals, onClose, onSubmit }: Omit<GoalFormDialogProps, "open">) => {
    const { t } = useLingui();
    const baseId = useId();
    const [values, setValues] = useState<GoalFormValues>(() => getGoalFormDefaults(editingGoal));
    const [submitted, setSubmitted] = useState(false);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const latest = editingGoal ? goals?.find((goal) => goal._id === editingGoal._id) : undefined;
    const { base, changed, showNewer, shown, switchVersion } = useNewerVersion({
        latest,
        opened: editingGoal,
        show: setValues,
        toValues: getGoalFormDefaults,
        values,
    });
    const titleError = submitted && !values.title.trim() ? t`Title is required` : undefined;

    const statusLabels: Record<GoalStatus, string> = {
        active: t`Active`,
        archived: t`Archived`,
        completed: t`Completed`,
    };

    const handleSubmit = async () => {
        setSubmitted(true);

        if (!values.title.trim()) {
            return;
        }

        setIsSubmitting(true);

        try {
            await onSubmit(values, base?.revision);
            onClose();
        } catch (error) {
            if (isChangedRefusal(error)) {
                toast.error(t`Not saved: this goal was changed since you opened it.`);
            } else if (editingGoal && getErrorCode(error) === "NOT_FOUND") {
                toast.error(t`This goal was deleted since you opened it`);
            } else {
                toast.error(error instanceof Error && error.message ? error.message : t`Failed to save goal`);
            }
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <DialogContent className="max-w-lg">
            <DialogHeader>
                <DialogTitle>{editingGoal ? t`Edit goal` : t`New goal`}</DialogTitle>
                <DialogDescription>{t`A goal groups tasks. Its progress follows from how many of them are done.`}</DialogDescription>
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
                {editingGoal && (
                    <TaskChangedNote
                        changed={changed}
                        isDeleted={goals !== undefined && latest === undefined}
                        onShowNewer={showNewer}
                        onSwitch={switchVersion}
                        shown={shown}
                        subject="goal"
                    />
                )}
                <DialogPanel>
                    <div className="divide-border/50 divide-y *:py-3 *:first:pt-0 *:last:pb-0">
                        <div className="space-y-2">
                            <Label htmlFor={`${baseId}-title`}>{t`Title`}</Label>
                            <Input
                                aria-describedby={titleError ? `${baseId}-title-error` : undefined}
                                aria-invalid={!!titleError}
                                id={`${baseId}-title`}
                                maxLength={TITLE_MAX}
                                onChange={(event) =>
                                    setValues((previous) => {
                                        return { ...previous, title: event.target.value };
                                    })
                                }
                                required
                                value={values.title}
                            />
                            {titleError && (
                                <p className="text-destructive text-xs" id={`${baseId}-title-error`}>
                                    {titleError}
                                </p>
                            )}
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor={`${baseId}-description`}>{t`Description`}</Label>
                            <Textarea
                                id={`${baseId}-description`}
                                onChange={(event) =>
                                    setValues((previous) => {
                                        return { ...previous, description: event.target.value };
                                    })
                                }
                                value={values.description}
                            />
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor={`${baseId}-criteria`}>{t`Success criteria`}</Label>
                            <Textarea
                                id={`${baseId}-criteria`}
                                maxLength={CRITERIA_MAX}
                                onChange={(event) =>
                                    setValues((previous) => {
                                        return { ...previous, successCriteria: event.target.value };
                                    })
                                }
                                value={values.successCriteria}
                            />
                        </div>
                        {editingGoal && (
                            <div className="space-y-2">
                                <Label id={`${baseId}-status`}>{t`Status`}</Label>
                                <Select
                                    items={(Object.keys(statusLabels) as GoalStatus[]).map((status) => {
                                        return { label: statusLabels[status], value: status };
                                    })}
                                    onValueChange={(value) =>
                                        setValues((previous) => {
                                            return { ...previous, status: (value ?? "active") as GoalStatus };
                                        })
                                    }
                                    value={values.status}
                                >
                                    <SelectTrigger aria-labelledby={`${baseId}-status`}>
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {(Object.keys(statusLabels) as GoalStatus[]).map((status) => (
                                            <SelectItem key={status} value={status}>
                                                {statusLabels[status]}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        )}
                    </div>
                </DialogPanel>
                <DialogFooter className="border-border/50 border-t" variant="bare">
                    <Button onClick={onClose} type="button" variant="outline">
                        {t`Cancel`}
                    </Button>
                    <DialogAction aria-busy={isSubmitting} disabled={isSubmitting} shortcut="mod-enter" type="submit">
                        {editingGoal ? t`Save changes` : t`Create goal`}
                    </DialogAction>
                </DialogFooter>
            </form>
        </DialogContent>
    );
};

const GoalFormDialog = ({ open, ...props }: GoalFormDialogProps) => (
    <Dialog onOpenChange={(nextOpen) => !nextOpen && props.onClose()} open={open}>
        {open && <GoalFormDialogBody key={props.editingGoal?._id ?? "new"} {...props} />}
    </Dialog>
);

export default GoalFormDialog;

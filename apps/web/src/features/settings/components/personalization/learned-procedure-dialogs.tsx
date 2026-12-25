"use client";

import { useLingui } from "@lingui/react/macro";
import { LEARNED_LIMITS } from "@neore/backend/skills/constants";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@neore/ui/components/dialog";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Input } from "@neore/ui/components/input";
import { Textarea } from "@neore/ui/components/textarea";
import type { FC } from "react";
import { useId, useState } from "react";

import { useImpersonating } from "@/features/admin/hooks/use-is-impersonating";
import { TOUCH_TARGET } from "@/lib/touch-target";

import type { LearnedProcedure } from "./learned-procedures-model";

interface ViewDialogProps {
    onOpenChange: (open: boolean) => void;
    open: boolean;
    procedure: LearnedProcedure;
}

/** The steps of one procedure, read-only. They come with the list, so opening this asks for nothing more. */
export const ViewProcedureDialog: FC<ViewDialogProps> = ({ onOpenChange, open, procedure }) => {
    const { t } = useLingui();
    const stepsId = useId();

    return (
        <Dialog onOpenChange={onOpenChange} open={open}>
            <DialogPopup>
                <DialogHeader>
                    <DialogTitle>{procedure.title}</DialogTitle>
                    <DialogDescription>{procedure.whenToUse}</DialogDescription>
                </DialogHeader>
                <DialogPanel className="space-y-1">
                    <p className="text-sm font-medium" id={stepsId}>
                        {t`Steps`}
                    </p>
                    <pre
                        aria-labelledby={stepsId}
                        className="bg-muted focus-visible:ring-ring/30 max-h-96 overflow-y-auto rounded-md p-3 text-xs break-words whitespace-pre-wrap outline-none focus-visible:ring-[2px]"
                        role="region"
                        // Long steps scroll inside a height-limited box a keyboard must be able to scroll.
                        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region takes focus to be scrolled by keyboard
                        tabIndex={0}
                    >
                        {procedure.steps}
                    </pre>
                </DialogPanel>
                <DialogFooter>
                    <DialogClose render={<Button className={TOUCH_TARGET} variant="outline" />}>{t`Close`}</DialogClose>
                </DialogFooter>
            </DialogPopup>
        </Dialog>
    );
};

interface EditDialogProps {
    onOpenChange: (open: boolean) => void;
    /** Resolves true when the edit is saved (the dialog closes); false when it was refused, which the caller has already shown. */
    onSave: (fields: { steps: string; title: string; whenToUse: string }) => Promise<boolean>;
    open: boolean;
    procedure: LearnedProcedure;
}

/** The form, mounted afresh each time the dialog opens, so a cancelled edit never leaks into the next one. */
const EditForm: FC<Omit<EditDialogProps, "open"> & { saving: boolean }> = ({ onOpenChange, onSave, procedure, saving }) => {
    const { t } = useLingui();
    // An admin acting as the owner changes the text without locking it (`updateLearnedSkill`), so the sentence differs. Unknown counts as
    // acting, so the lock is never promised on a first render.
    const impersonating = useImpersonating();
    const ids = { steps: useId(), title: useId(), whenToUse: useId() };
    const [draft, setDraft] = useState({ steps: procedure.steps, title: procedure.title, whenToUse: procedure.whenToUse });
    const trimmed = { steps: draft.steps.trim(), title: draft.title.trim(), whenToUse: draft.whenToUse.trim() };
    const complete = trimmed.steps !== "" && trimmed.title !== "" && trimmed.whenToUse !== "";
    const changed = trimmed.steps !== procedure.steps || trimmed.title !== procedure.title || trimmed.whenToUse !== procedure.whenToUse;

    const save = async () => {
        if (await onSave(trimmed)) {
            onOpenChange(false);
        }
    };

    return (
        <>
            <DialogHeader>
                <DialogTitle>{t`Edit procedure`}</DialogTitle>
                <DialogDescription>
                    {impersonating
                        ? t`You are acting as this account, so saving changes the text without locking it: the assistant may still rewrite it or archive it to make room.`
                        : t`Saving locks this procedure: the assistant won't rewrite it, and it is never archived to make room.`}
                </DialogDescription>
            </DialogHeader>
            <DialogPanel className="space-y-3">
                <div className="space-y-1">
                    <label className="text-sm font-medium" htmlFor={ids.title}>{t`Title`}</label>
                    <Input
                        // Fixed while a save runs: text typed meanwhile would be lost when the save closes the dialog.
                        disabled={saving}
                        id={ids.title}
                        maxLength={LEARNED_LIMITS.title}
                        onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                        required
                        value={draft.title}
                    />
                </div>
                <div className="space-y-1">
                    <label className="text-sm font-medium" htmlFor={ids.whenToUse}>{t`When to use`}</label>
                    <Textarea
                        className="min-h-16"
                        // Fixed while a save runs: text typed meanwhile would be lost when the save closes the dialog.
                        disabled={saving}
                        id={ids.whenToUse}
                        maxLength={LEARNED_LIMITS.whenToUse}
                        onChange={(event) => setDraft({ ...draft, whenToUse: event.target.value })}
                        required
                        value={draft.whenToUse}
                    />
                </div>
                <div className="space-y-1">
                    <label className="text-sm font-medium" htmlFor={ids.steps}>{t`Steps`}</label>
                    <Textarea
                        className="min-h-40"
                        // Fixed while a save runs: text typed meanwhile would be lost when the save closes the dialog.
                        disabled={saving}
                        id={ids.steps}
                        maxLength={LEARNED_LIMITS.steps}
                        onChange={(event) => setDraft({ ...draft, steps: event.target.value })}
                        required
                        value={draft.steps}
                    />
                </div>
            </DialogPanel>
            <DialogFooter>
                <Button className={TOUCH_TARGET} disabled={saving} onClick={() => onOpenChange(false)} variant="ghost">
                    {t`Cancel`}
                </Button>
                <DialogAction className={TOUCH_TARGET} disabled={saving || !complete || !changed} onClick={async () => await save()} shortcut="mod-enter">
                    {saving ? t`Saving…` : t`Save`}
                </DialogAction>
            </DialogFooter>
        </>
    );
};

export const EditProcedureDialog: FC<EditDialogProps> = ({ onOpenChange, open, onSave, procedure }) => {
    const [saving, setSaving] = useState(false);

    const save: EditDialogProps["onSave"] = async (fields) => {
        setSaving(true);

        // A promise's own `finally`, not a `try … finally` block, which the React Compiler skips (apps/web/AGENTS.md).
        return await onSave(fields).finally(() => {
            setSaving(false);
        });
    };

    // While a save runs nothing dismisses the dialog (its close button, Escape, the backdrop): the request can still lock the
    // procedure, and a refused one keeps its draft open to fix.
    return (
        <Dialog
            onOpenChange={(next) => {
                if (next || !saving) {
                    onOpenChange(next);
                }
            }}
            open={open}
        >
            <DialogPopup>{open && <EditForm onOpenChange={onOpenChange} onSave={save} procedure={procedure} saving={saving} />}</DialogPopup>
        </Dialog>
    );
};

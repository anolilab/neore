import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { StatusMessage } from "@neore/ui/components/status-message";
import { Textarea } from "@neore/ui/components/textarea";
import type { FC, KeyboardEvent } from "react";
import { useEffect } from "react";

import type { TeamNoteDraft } from "../lib/team-notes";

const NONE = "__none__";

/**
 * The fields of one note or decision being added, suggested or changed. It sits inside the project's own form, so it is no form
 * itself: its buttons never submit, and Enter in a one-line field saves this entry, not the project.
 */
const TeamNoteForm: FC<{
    /** Says why the project could not be saved while this entry is open. */
    describedBy: string | undefined;
    draft: TeamNoteDraft;
    errorId: string;
    heading: string;
    /** Names the fields (`-title`, `-body`, `-why`, `-date`), so a refused save can focus one. */
    id: string;
    /** The field the last refused save named. */
    invalid: string | undefined;
    isSaving: boolean;
    onCancel: () => void;
    onChange: (draft: TeamNoteDraft) => void;
    onSubmit: () => void;
    /** The decisions this one may replace; none offers no choice. */
    replaceable: { id: string; title: string }[];
    submitId: string;
    /** The entry this draft replaces was retired or replaced meanwhile. */
    targetGone: boolean;
}> = ({ describedBy, draft, errorId, heading, id, invalid, isSaving, onCancel, onChange, onSubmit, replaceable, submitId, targetGone }) => {
    const { t } = useLingui();
    const isDecision = draft.kind === "decision";
    const isNew = draft.mode !== "edit";
    const labels = { create: t`Add`, edit: t`Save`, suggest: t`Send suggestion` };
    // Read-only rather than disabled while saving: a disabled field drops focus, and text typed then would be lost.
    const invalidProps = (field: string) => {
        return { readOnly: isSaving, ...(invalid === field && { "aria-describedby": errorId, "aria-invalid": true }) };
    };
    const onEnter = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) {
            return;
        }

        event.preventDefault();
        onSubmit();
    };

    useEffect(() => {
        document.querySelector<HTMLElement>(`#${CSS.escape(`${id}-title`)}`)?.focus();
    }, [id]);

    return (
        <div aria-labelledby={`${id}-heading`} className="space-y-3 rounded-md border p-3" role="group">
            <h4 className="text-sm font-medium" id={`${id}-heading`}>
                {heading}
            </h4>
            <div className="space-y-1">
                <Label htmlFor={`${id}-title`}>{t`Title`}</Label>
                <Input
                    aria-required="true"
                    autoComplete="off"
                    id={`${id}-title`}
                    onChange={(event) => onChange({ ...draft, title: event.target.value })}
                    onKeyDown={onEnter}
                    value={draft.title}
                    {...invalidProps("title")}
                />
            </div>
            <div className="space-y-1">
                <Label htmlFor={`${id}-body`}>{isDecision ? t`What was decided` : t`Note`}</Label>
                <Textarea
                    aria-required="true"
                    autoComplete="off"
                    id={`${id}-body`}
                    onChange={(event) => onChange({ ...draft, body: event.target.value })}
                    value={draft.body}
                    {...invalidProps("body")}
                />
            </div>
            {isDecision && (
                <div className="space-y-1">
                    <Label htmlFor={`${id}-why`}>{t`Why`}</Label>
                    <Textarea
                        aria-required="true"
                        autoComplete="off"
                        id={`${id}-why`}
                        onChange={(event) => onChange({ ...draft, why: event.target.value })}
                        value={draft.why}
                        {...invalidProps("why")}
                    />
                </div>
            )}
            {isDecision && isNew && (
                <>
                    <div className="space-y-1">
                        <Label htmlFor={`${id}-date`}>{t`Decided on`}</Label>
                        <Input
                            aria-describedby={invalid === "decidedOn" ? errorId : `${id}-date-hint`}
                            aria-invalid={invalid === "decidedOn" || undefined}
                            id={`${id}-date`}
                            // The backend's day is the UTC one.
                            max={new Date().toISOString().slice(0, 10)}
                            onChange={(event) => onChange({ ...draft, decidedOn: event.target.value })}
                            onKeyDown={onEnter}
                            readOnly={isSaving}
                            type="date"
                            value={draft.decidedOn}
                        />
                        <p className="text-muted-foreground text-xs" id={`${id}-date-hint`}>{t`Left empty, it is today.`}</p>
                    </div>
                    {replaceable.length > 0 && (
                        <div className="space-y-1">
                            <Label htmlFor={`${id}-replaces`}>{t`Replaces`}</Label>
                            <Select
                                items={[
                                    { label: t`Nothing`, value: NONE },
                                    ...replaceable.map((entry) => {
                                        return { label: entry.title, value: entry.id };
                                    }),
                                ]}
                                onValueChange={(value) => onChange({ ...draft, supersedesId: value === null || value === NONE ? "" : String(value) })}
                                readOnly={isSaving}
                                value={targetGone ? NONE : draft.supersedesId || NONE}
                            >
                                <SelectTrigger id={`${id}-replaces`}>
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value={NONE}>{t`Nothing`}</SelectItem>
                                    {replaceable.map((entry) => (
                                        <SelectItem key={entry.id} value={entry.id}>
                                            {entry.title}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    )}
                    <Label className="flex items-center gap-2 font-normal">
                        <Checkbox checked={draft.standing} onCheckedChange={(standing) => onChange({ ...draft, standing })} readOnly={isSaving} />
                        {t`Standing decision: applies to all work in the project`}
                    </Label>
                </>
            )}
            <StatusMessage className="text-muted-foreground text-xs">
                {targetGone && t`The entry this replaces is no longer there. This will be saved on its own.`}
            </StatusMessage>
            <div className="flex gap-2">
                <Button aria-describedby={describedBy} aria-disabled={isSaving} id={submitId} onClick={onSubmit} size="sm" type="button">
                    {isSaving ? t`Saving...` : labels[draft.mode]}
                </Button>
                <Button disabled={isSaving} onClick={onCancel} size="sm" type="button" variant="ghost">
                    {t`Cancel`}
                </Button>
            </div>
        </div>
    );
};

export default TeamNoteForm;

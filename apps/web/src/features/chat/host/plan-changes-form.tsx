"use client";

import { useLingui } from "@lingui/react/macro";
import { MAX_HOST_PROMPT_CHARS } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Textarea } from "@neore/ui/components/textarea";
import type { FC, RefCallback } from "react";
import { useId } from "react";

import { cleanPromptText } from "@/features/chat/core/utils/prompt-queue";
import isImeKey from "@/lib/is-ime-key";

import type { PlanChangesControls } from "./host-permission-card";

interface FormProps {
    busy: boolean;
    field: NonNullable<PlanChangesControls["field"]>;
    /** Takes the form once it is on screen, so the press that opened it can put the focus in it. */
    formRef: RefCallback<HTMLDivElement>;
    onClose: () => void;
    onSend: () => void;
    onText: (text: string) => void;
}

/** The text field of "Ask for changes", inside the plan's card, with Send and the way out. */
const PlanChangesForm: FC<FormProps> = ({ busy, field, formRef, onClose, onSend, onText }) => {
    const { t } = useLingui();
    const id = useId();
    const errorId = useId();
    const noteId = useId();
    const { error, isDeclined, isGone, isSending, text } = field;
    // Nothing is sent for a request that went away on its own: the person may still take the words along.
    const isUnanswerable = isGone && !isDeclined && !isSending;
    const leavesWords = isDeclined || isGone;
    const canSend = !busy && !isSending && !isUnanswerable && cleanPromptText(text) !== "";

    let note: string | undefined;

    if (isUnanswerable) {
        note = t`That request is no longer waiting.`;
    } else if (isDeclined && error !== undefined) {
        note = t`The plan was declined, but your message was not sent.`;
    }

    return (
        <div className="mt-2 flex flex-col gap-2" ref={formRef}>
            <label className="text-xs font-medium" htmlFor={id}>
                {t`What should change?`}
            </label>
            <Textarea
                aria-describedby={[note !== undefined && noteId, error !== undefined && errorId].filter(Boolean).join(" ") || undefined}
                id={id}
                maxLength={MAX_HOST_PROMPT_CHARS}
                onChange={(event) => onText(event.target.value)}
                onKeyDown={(event) => {
                    // As the message box: Enter sends, Shift+Enter is a new line. Escape closes the field, not what stands around it.
                    if (isImeKey(event.nativeEvent)) {
                        return;
                    }

                    if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();

                        if (!isSending) {
                            onClose();
                        }
                    } else if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();

                        if (canSend && !event.repeat) {
                            onSend();
                        }
                    }
                }}
                readOnly={isSending}
                rows={3}
                value={text}
            />
            {note !== undefined && (
                <p className="text-warning-foreground text-xs" id={noteId} role="note">
                    {note}
                </p>
            )}
            {error !== undefined && (
                <p className="text-destructive text-xs" id={errorId} role="alert">
                    {error}
                </p>
            )}
            <div className="flex flex-wrap gap-2">
                <Button disabled={isSending} onClick={onClose} size="sm" type="button" variant="outline">
                    {leavesWords ? t`Move to message box` : t`Cancel`}
                </Button>
                {!isUnanswerable && (
                    <Button disabled={!canSend} onClick={onSend} size="sm" type="button">
                        {t`Send`}
                    </Button>
                )}
            </div>
        </div>
    );
};

export default PlanChangesForm;

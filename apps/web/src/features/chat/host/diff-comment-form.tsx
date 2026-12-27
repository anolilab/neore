"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { MAX_COMMENT_CHARS } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import type { FC, KeyboardEvent } from "react";
import { useEffect, useId, useRef, useState } from "react";

import isImeKey from "@/lib/is-ime-key";

import { useUnfinishedCommentsStore } from "./unfinished-comments-store";

interface DiffCommentFormProps {
    /** The box (`boxKey`) this form shows: its text outlives the form. */
    box: string;
    /** The thread's draft holds as many comments as it may: nothing more can be added until some are sent or removed. */
    full: boolean;
    /** Names the box: the file and lines the comment is on, which can be out of view or not selected any more. */
    label: string;
    onCancel: () => void;
    /** Returns whether the comment was stored; the caller closes the box only then. */
    onSubmit: (text: string) => boolean;
}

/** A comment box for one place in a diff. Takes focus when it is asked for; Escape closes it, Ctrl or Cmd with Enter adds. */
const DiffCommentForm: FC<DiffCommentFormProps> = ({ box, full, label, onCancel, onSubmit }) => {
    const { t } = useLingui();
    const text = useUnfinishedCommentsStore((state) => state.boxes[box]?.text ?? "");
    const isFocusDue = useUnfinishedCommentsStore((state) => state.boxes[box]?.isFocusDue === true);
    const isRefused = useUnfinishedCommentsStore((state) => state.boxes[box]?.isRefused === true);
    const fieldId = useId();
    const reasonId = useId();
    const [refused, setRefused] = useState(false);
    const field = useRef<HTMLTextAreaElement>(null);
    const trimmed = text.trim();

    // Not a box that comes back with its text, as the diff is opened again.
    useEffect(() => {
        if (!isFocusDue) {
            return;
        }

        field.current?.focus();
        useUnfinishedCommentsStore.getState().focused(box);
    }, [box, isFocusDue]);

    const submit = () => {
        if (trimmed !== "" && !full) {
            setRefused(!onSubmit(trimmed));
        }
    };

    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
        } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !isImeKey(event.nativeEvent)) {
            event.preventDefault();
            submit();
        }
    };

    return (
        <form
            className="flex flex-col gap-2 p-2"
            onSubmit={(event) => {
                event.preventDefault();
                submit();
            }}
        >
            <label className="text-muted-foreground text-xs wrap-anywhere" htmlFor={fieldId}>
                {label}
            </label>
            {isRefused && (
                <p className="text-xs font-medium" id={reasonId}>
                    {t`Save or discard your earlier comment on this file before you start another.`}
                </p>
            )}
            <textarea
                aria-describedby={isRefused ? reasonId : undefined}
                className="bg-background min-h-16 w-full resize-y rounded-md border px-2 py-1 text-sm"
                id={fieldId}
                maxLength={MAX_COMMENT_CHARS}
                onChange={(event) => {
                    useUnfinishedCommentsStore.getState().write(box, event.target.value);
                    setRefused(false);
                }}
                onKeyDown={onKeyDown}
                placeholder={t`What should the agent change?`}
                ref={field}
                spellCheck
                value={text}
            />
            {(full || refused) && (
                <p className="text-xs text-amber-700 dark:text-amber-300" role="alert">
                    <Trans>The draft is full. Send or remove some comments before adding more.</Trans>
                </p>
            )}
            <div className="flex gap-2">
                <Button disabled={trimmed === "" || full} size="sm" type="submit">
                    <Trans>Add comment</Trans>
                </Button>
                <Button onClick={onCancel} size="sm" type="button" variant="outline">
                    <Trans>Cancel</Trans>
                </Button>
            </div>
        </form>
    );
};

export default DiffCommentForm;

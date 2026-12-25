"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Textarea } from "@neore/ui/components/textarea";
import { useId, useLayoutEffect, useRef, useState } from "react";

import type { ComposerControl } from "./draft-edits";

/** What the person reads when a save threw instead of answering with a reason. */
export const useSaveFailedMessage = (): string => {
    const { t } = useLingui();

    return t`Could not save this. Try again.`;
};

const always = (): ComposerControl => "textarea";

/**
 * The fields of one comment box, with its text, pending state and error held by the owner, so the owner can keep them while
 * the box is drawn again elsewhere. When the box mounts, `takeFocus` names the control to focus (none: focus stays where it is);
 * a control that is disabled or gone gives its focus to the text area. When the box goes while one of its controls holds focus,
 * `onRelease` is told which, so an owner can hand focus to the same control of the box that replaces it.
 */
export const ComposerForm = ({
    body,
    error,
    label,
    onBodyChange,
    onCancel,
    onRelease,
    onSubmit,
    pending,
    submitLabel,
    takeFocus,
}: {
    body: string;
    error: string | null;
    label: string;
    onBodyChange: (body: string) => void;
    onCancel: () => void;
    onRelease?: (control: ComposerControl) => void;
    onSubmit: () => void;
    pending: boolean;
    submitLabel: string;
    takeFocus: () => ComposerControl | undefined;
}) => {
    const { t } = useLingui();
    const id = useId();
    const errorId = useId();
    const hintId = useId();
    const statusId = useId();
    const form = useRef<HTMLFormElement>(null);
    // The latest callbacks, read by the effect below, which must run only when the box mounts and goes.
    const latest = useRef({ onRelease, takeFocus });

    useLayoutEffect(() => {
        latest.current = { onRelease, takeFocus };
    });

    // A save that starts disables the text area: focus held there goes to Save, which stays focusable while it is disabled.
    const handOffToSave = () => {
        const field = form.current?.querySelector("textarea") ?? null;

        if (field !== null && document.activeElement === field) {
            form.current?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
        }
    };

    // The submit handler hands focus over before the save starts, so before the text area is disabled (a browser blurs a control the
    // moment it becomes disabled, ahead of any effect). This one covers an owner that sets `pending` without the form's own submit.
    useLayoutEffect(() => {
        if (pending) {
            handOffToSave();
        }
    }, [pending]);

    // Layout effects, not passive ones: when a box is replaced by another, the old one's cleanup runs before the new one's
    // effect, and its controls are still attached then, so "which one held focus" can still be read.
    useLayoutEffect(() => {
        const formNode = form.current;
        const field = form.current?.querySelector("textarea") ?? null;
        const controls = {
            cancel: form.current?.querySelector<HTMLButtonElement>('button[type="button"]') ?? null,
            save: form.current?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null,
            textarea: field,
        };
        const wanted = latest.current.takeFocus();

        if (wanted !== undefined) {
            const control = controls[wanted];

            // A control that is disabled (a save is under way) takes no focus: the form itself does, so focus stays in the editor.
            const target = control !== null && !control.disabled ? control : field;

            (target !== null && !target.disabled ? target : form.current)?.focus();
        }

        return () => {
            // The form itself holds focus while a save disables its controls: the text area is what the replacement takes it as.
            const held =
                (Object.keys(controls) as ComposerControl[]).find((name) => controls[name] !== null && document.activeElement === controls[name]) ??
                (document.activeElement === formNode ? "textarea" : undefined);

            if (held !== undefined) {
                latest.current.onRelease?.(held);
            }
        };
    }, []);

    let describedBy: string | undefined;

    if (pending) {
        describedBy = statusId;
    } else if (body.trim() === "") {
        describedBy = hintId;
    }

    // The hint is read at the text area's own focus stop (the composer opens focused there), not only on the button, next to any error.
    const hintShown = body.trim() === "" && !pending;
    const fieldDescribedBy = [hintShown && hintId, error !== null && errorId].filter((part): part is string => part !== false).join(" ") || undefined;

    return (
        <form
            className="space-y-2"
            onSubmit={(event) => {
                event.preventDefault();
                handOffToSave();
                onSubmit();
            }}
            ref={form}
            tabIndex={-1}
        >
            <label className="sr-only" htmlFor={id}>
                {label}
            </label>
            <Textarea
                aria-describedby={fieldDescribedBy}
                disabled={pending}
                id={id}
                onChange={(event) => {
                    onBodyChange(event.target.value);
                }}
                value={body}
            />
            {hintShown && (
                <p className="text-muted-foreground text-xs" id={hintId}>
                    {t`Write some text first: the button stays off while the box is empty.`}
                </p>
            )}
            {error !== null && (
                <p className="text-destructive text-xs" id={errorId} role="alert">
                    {error}
                </p>
            )}
            <div className="flex items-center gap-2">
                <Button aria-describedby={describedBy} disabled={pending || body.trim() === ""} focusableWhenDisabled size="sm" type="submit">
                    {submitLabel}
                </Button>
                <Button disabled={pending} focusableWhenDisabled onClick={onCancel} size="sm" type="button" variant="ghost">
                    {t`Cancel`}
                </Button>
                {/* Always in the page and never hidden while empty (a hidden region is out of the accessibility tree, and the text inserted
                    with it is not announced): it takes no room while it has no text. */}
                <span aria-live="polite" className="text-muted-foreground text-xs" id={statusId} role="status">
                    {pending ? t`Saving…` : null}
                </span>
            </div>
        </form>
    );
};

/**
 * A box for one comment that keeps its own state. `onSubmit` answers `null` when it was taken, or the reason it was not,
 * which is shown under the box with the text kept so nothing typed is lost.
 */
const CommentComposer = ({
    initial = "",
    label,
    onCancel,
    onChange,
    onSubmit,
    submitLabel,
}: {
    initial?: string;
    label: string;
    onCancel: () => void;
    /** Told of every change, for an owner that keeps the text while the box is off the screen. */
    onChange?: (body: string) => void;
    onSubmit: (body: string) => Promise<string | null>;
    submitLabel: string;
}) => {
    const failedMessage = useSaveFailedMessage();
    const [body, setBody] = useState(initial);
    const [error, setError] = useState<string | null>(null);
    const [pending, setPending] = useState(false);

    return (
        <ComposerForm
            body={body}
            error={error}
            label={label}
            onBodyChange={(next) => {
                setBody(next);
                onChange?.(next);
            }}
            onCancel={onCancel}
            onSubmit={async () => {
                setPending(true);
                setError(null);

                try {
                    setError(await onSubmit(body));
                } catch {
                    setError(failedMessage);
                } finally {
                    setPending(false);
                }
            }}
            pending={pending}
            submitLabel={submitLabel}
            takeFocus={always}
        />
    );
};

export default CommentComposer;

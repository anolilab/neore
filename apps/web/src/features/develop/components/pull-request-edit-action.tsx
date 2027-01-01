"use client";

import { useLingui } from "@lingui/react/macro";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "@neore/ui/components/dialog";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { StatusMessage } from "@neore/ui/components/status-message";
import { Textarea } from "@neore/ui/components/textarea";
import { useEffect, useId, useRef, useState } from "react";

import type { Held } from "../lib/held-state";
import { useHeldState } from "../lib/held-state";
import type { Feedback } from "../lib/pull-request-action-feedback";
import { attempt, useActionFeedback, useSingleFlight } from "../lib/pull-request-action-feedback";
import type { PullRequestActions } from "../lib/use-pull-request-actions";

/** The most characters a host title holds; the backend refuses a longer one with the same bound. */
const MAX_TITLE = 256;
/** The most characters a description holds, the bound the backend's edit input checks. */
const MAX_BODY = 65_536;

/** A textarea reports line breaks as \n; a description from the host may carry \r\n. Compared apart from that, a re-typed original is no change. */
const normalizeLineEndings = (text: string): string => text.replaceAll("\r\n", "\n");

/** Whether a typed field is still to be written: it is not what it started as, and the host does not already hold it. */
const differs = (typed: string, original: string, host: string): boolean => typed !== original && typed !== host;

export interface Expected {
    baseBranch: string;
    baseSha: string;
    headSha: string;
}

/** The edit in progress: the text typed, and the page as it was when the dialog opened. */
export interface EditDraft {
    body: string;
    /** The head, base branch and base commit the page showed when the dialog opened: the host holds the write to them. */
    expected?: Expected;
    original: { body: string; title: string };
    title: string;
    truncated: boolean;
}

/**
 * The title and description edit: its button, and the dialog that holds the typed text until the host answers. A refusal keeps
 * the dialog open with its reason; an unconfirmed answer or a saved edit closes it, unless a typed description the host will not
 * take is still on screen: then the dialog stays, with a notice, until the editor closes it.
 */
const EditPullRequestAction = ({
    actions,
    body,
    bodyTruncated,
    busy,
    editing: heldEditing,
    expected,
    hostLabel,
    onFeedback,
    requestNoun,
    stale = false,
    title,
}: {
    actions: PullRequestActions;
    body: string;
    /** The host cut the description short: saving it would write the cut text back, so it stays as it is. */
    bodyTruncated: boolean;
    busy: boolean;
    /** The edit in progress, held by the page: a denial that replaces the page unmounts this component, and the typed text must outlive it. */
    editing?: Held<EditDraft | null>;
    /** The comparison this page shows; none when the host names no base commit, and then Save refuses: an edit is never sent without a revision to hold it to. */
    expected?: Expected;
    hostLabel: string;
    onFeedback: (feedback: Feedback | null) => void;
    requestNoun: string;
    /** The page this edit starts from is not confirmed current (a refresh was refused, failed or is under way): nothing is saved over it. */
    stale?: boolean;
    title: string;
}) => {
    const { i18n, t } = useLingui();
    const titleId = useId();
    const { settled } = useActionFeedback(hostLabel);
    const singleFlight = useSingleFlight();
    // `original` is the page as it was when the dialog opened: a later refetch must not turn an untouched field into a write.
    // `truncated` is captured when the dialog opens: a refetch during the edit must not change what Save writes.
    const [editing, setEditing] = useHeldState<EditDraft | null>(null, heldEditing);
    // A refused save keeps the dialog open with its reason, so the typed text is still there to correct.
    const [editProblem, setEditProblem] = useState<string | null>(null);
    // A typed description the host will not take stays on screen, so closing the dialog is the editor's own choice, never a side effect of Save.
    const [descriptionUnsent, setDescriptionUnsent] = useState(false);
    // The answer to a title write that was lost, shown in the dialog too: the panel behind it is covered while the dialog stays open.
    const [titleUnconfirmed, setTitleUnconfirmed] = useState<string | null>(null);

    // A field being edited that the host's page has since changed under the dialog (a refresh brought someone else's text): saving would
    // replace their text with the dialog's, so it waits until the editor has chosen which one stays.
    type Editing = NonNullable<typeof editing>;
    const titleTypedIn = (current: Editing) => current.title.trim() !== current.original.title.trim();
    const bodyTypedIn = (current: Editing) => normalizeLineEndings(current.body) !== normalizeLineEndings(current.original.body);
    const titleConflicts = (current: Editing) =>
        titleTypedIn(current) && title.trim() !== current.original.title.trim() && current.title.trim() !== title.trim();
    // A description the host now cuts short is one it refuses to write over, however the visible text compares: a description at the display
    // limit that someone appended to still shows the same text, so the flag, not the text, tells that a typed description can no longer be sent.
    // A description the dialog locked because the host cut it short, and the host now returns in full: the field stays locked until the editor
    // chooses (a draft kept only for copying is never sent over the host's text unasked), even when the title has no conflict of its own.
    const bodyRecovered = (current: Editing) => current.truncated && !bodyTruncated;
    const bodyConflicts = (current: Editing) =>
        bodyRecovered(current) ||
        (!current.truncated &&
            bodyTypedIn(current) &&
            (bodyTruncated ||
                (normalizeLineEndings(body) !== normalizeLineEndings(current.original.body) &&
                    normalizeLineEndings(current.body) !== normalizeLineEndings(body))));
    // A typed description the dialog keeps on screen but does not send (the host cut the description short): the save says so.
    const bodyKeptUnsent = (current: Editing) => current.truncated && bodyTypedIn(current);
    const changedOnHost = editing !== null && (titleConflicts(editing) || bodyConflicts(editing));

    const titleField = useRef<HTMLInputElement>(null);
    // Whether a conflict choice holds focus: the choices go away when a refresh settles the conflict on its own, and focus must not fall to the page.
    const choiceFocused = useRef(false);

    useEffect(() => {
        if (changedOnHost || !choiceFocused.current) {
            return;
        }

        choiceFocused.current = false;

        if (document.activeElement === null || document.activeElement === document.body) {
            titleField.current?.focus();
        }
    }, [changedOnHost]);

    /**
     * Starts the dialog's base over from the page as it is now. Only a field the host changed under the editor's own change is a
     * choice: `keepMine` keeps the text typed there, else the host's text replaces it. A field the host did not change keeps what was typed.
     */
    const rebase = (keepMine: boolean) => {
        setEditing((current) => {
            if (current === null) {
                return current;
            }

            // A description the host has since cut short is one the host refuses to write over: any request that carries a body is
            // refused, and a title in the same request with it. So the dialog takes the host's flag and locks the field whichever choice
            // is made, and Save sends the title alone. "Keep my text" keeps what was typed on screen (read-only, so it can be copied)
            // but never sends it.
            // A description conflict the editor already resolved by keeping their text (the host still cuts it short) is not asked again:
            // a later choice about the title alone must not take the typed description away.
            const bodyKept = current.truncated && bodyTruncated;
            // A draft kept only for copying (the dialog marked the description cut short) whose host description is no longer cut short
            // was never part of a save: "Use the latest text" replaces it with what the host has now, so Save cannot send it over that text.
            const copyOnlyDraftOutdated = current.truncated && !bodyTruncated;
            const keepBody = bodyTypedIn(current) && (keepMine || bodyKept || (!bodyTruncated && !bodyConflicts(current) && !copyOnlyDraftOutdated));

            return {
                ...current,
                body: keepBody ? current.body : body,
                original: { body, title },
                title: titleTypedIn(current) && (keepMine || !titleConflicts(current)) ? current.title : title,
                truncated: bodyTruncated,
            };
        });
        // Both choices go from the dialog: the button that held focus is removed, so focus moves to the title, which stays.
        titleField.current?.focus();
    };

    const titleEmpty = (editing?.title ?? "").trim() === "";
    // The host's limit on a title, the same bound the server enforces: a longer one is said here, before the write.
    const titleTooLong = (editing?.title ?? "").trim().length > MAX_TITLE;
    const titleProblem = titleEmpty || titleTooLong;
    const bodyLocked = editing?.truncated === true;
    const bodyTooLong = !bodyLocked && (editing?.body ?? "").length > MAX_BODY;

    const submitEdit = async () => {
        // A page that may be behind the host's is no base for a write: the host's newer title or description would be overwritten.
        if (editing === null || stale || changedOnHost) {
            return;
        }

        // Compared trimmed, as the host keeps it: a stray space is no change, and must not overwrite a newer title. A field the host already
        // holds as typed (another editor saved the same text) is settled, as the conflict check treats it: it is not sent, since the server would
        // refuse the whole save against the text it started from.
        const change = {
            ...(differs(editing.title.trim(), editing.original.title.trim(), title.trim()) && { title: editing.title.trim() }),
            ...(!editing.truncated &&
                differs(normalizeLineEndings(editing.body), normalizeLineEndings(editing.original.body), normalizeLineEndings(body)) && { body: editing.body }),
        };
        // The comparison the page shows now: a push, retarget or base advance while the dialog was open is on screen (the save waits for the
        // refresh), so the edit goes against it and not against the one the dialog opened on, which the host would refuse for good.
        const sentAgainst = expected ?? editing.expected;

        const keptUnsent = bodyKeptUnsent(editing);

        onFeedback(null);
        setEditProblem(null);

        setDescriptionUnsent(false);
        setTitleUnconfirmed(null);

        if (Object.keys(change).length === 0) {
            // Nothing is written, and closing would drop the typed description without a word: the dialog stays and says so.
            if (keptUnsent) {
                setDescriptionUnsent(true);
            } else {
                setEditing(null);
            }

            return;
        }

        // No base commit on the page (or none in the comparison the dialog opened on): the server could not hold the edit to a revision, so nothing is sent.
        if (sentAgainst === undefined || sentAgainst.baseSha === "") {
            setEditProblem(t`Could not confirm which version of this ${requestNoun} you are editing. Reload the page and try again.`);

            return;
        }

        // The text each changed field started from goes with the write: the server compares it with the host's text just before writing.
        const original = {
            ...(change.title !== undefined && { title: editing.original.title }),
            ...(change.body !== undefined && { body: editing.original.body }),
        };
        const result = await attempt(actions.edit.mutateAsync({ ...change, expected: sentAgainst, original }));

        // Someone changed a field on the host after this page read it, and nothing was written: the dialog keeps the typed text, and the
        // refreshed page brings the host's text with the choice between the two.
        if ("outcome" in result && result.outcome.status === "changed") {
            setEditProblem(t`The title or description changed on ${hostLabel} while you were editing. Saving now would replace the newer text.`);

            return;
        }

        // The typed description is not part of this request when the host cut it short: the confirmation must not claim it was saved.
        const next = settled(result, {
            kind: "success",
            text: keptUnsent ? t`Saved the title on ${hostLabel}. The description was not saved.` : t`Saved on ${hostLabel}.`,
        });

        // A refusal changed nothing: the dialog stays open with its reason and the typed text. Anything else closes it, except where a
        // typed description was kept unsent (below).
        if (next.kind === "error" && !next.unconfirmed) {
            setEditProblem(next.text);
            // The dialog may have been closed while the write was pending: the refusal is shown on the panel too.
            onFeedback(next);

            return;
        }

        if (keptUnsent && next.kind === "error") {
            // The answer to the title write is unknown (its reply was lost): the typed description was never in the request, so it stays on
            // screen with the notice, and the editor closes the dialog once the title is known to be saved.
            setDescriptionUnsent(true);
            setTitleUnconfirmed(next.text);
            onFeedback(next);

            return;
        }

        if (keptUnsent) {
            // The title went; the description did not. The dialog stays with the typed text (the title now counts as saved), until the editor closes it.
            const savedTitle = editing.title;

            setEditing((current) => (current === null ? current : { ...current, original: { ...current.original, title: savedTitle } }));
            setDescriptionUnsent(true);
            onFeedback(next);

            return;
        }

        // Closes only the text this save sent: text typed (or reopened) while it was pending is a newer draft, and stays.
        setEditing((current) => (current === editing ? null : current));
        onFeedback(next);
    };

    // A second Save must not send a second edit over a newer change: each is guarded on its click.
    const saveEdit = singleFlight("edit", submitEdit);

    return (
        <>
            <Button
                disabled={busy || stale}
                focusableWhenDisabled
                onClick={() => {
                    setEditing({ body, ...(expected !== undefined && { expected }), original: { body, title }, title, truncated: bodyTruncated });
                    setEditProblem(null);
                    setDescriptionUnsent(false);
                    setTitleUnconfirmed(null);
                }}
                variant="outline"
            >
                {t`Edit title and description`}
            </Button>
            <Dialog onOpenChange={(open) => !open && setEditing(null)} open={editing !== null}>
                <DialogPopup>
                    <DialogHeader>
                        <DialogTitle>{t`Edit this ${requestNoun}`}</DialogTitle>
                        <DialogDescription>{t`${hostLabel} shows the new title and description to everyone who can see this ${requestNoun}.`}</DialogDescription>
                    </DialogHeader>
                    <div aria-busy={actions.edit.isPending} className="space-y-3 px-6">
                        <div className="space-y-1">
                            <Label htmlFor={`${titleId}-title`}>{t`Title`}</Label>
                            <Input
                                aria-describedby={
                                    [titleProblem && `${titleId}-title-note`, titleUnconfirmed !== null && `${titleId}-title-unconfirmed`]
                                        .filter((id): id is string => id !== false)
                                        .join(" ") || undefined
                                }
                                aria-invalid={titleProblem || undefined}
                                id={`${titleId}-title`}
                                onChange={(event) => setEditing((current) => (current === null ? current : { ...current, title: event.target.value }))}
                                readOnly={actions.edit.isPending}
                                ref={titleField}
                                required
                                value={editing?.title ?? ""}
                            />
                            {titleProblem && (
                                <p className="text-destructive text-xs" id={`${titleId}-title-note`} role="alert">
                                    {titleTooLong
                                        ? t`A ${requestNoun} title is at most ${i18n.number(MAX_TITLE)} characters.`
                                        : t`A ${requestNoun} needs a title. Enter one to save.`}
                                </p>
                            )}
                        </div>
                        <div className="space-y-1">
                            <Label htmlFor={`${titleId}-body`}>{t`Description`}</Label>
                            <Textarea
                                aria-describedby={
                                    [(bodyLocked || bodyTooLong) && `${titleId}-body-note`, descriptionUnsent && `${titleId}-body-unsent`]
                                        .filter((id): id is string => id !== false)
                                        .join(" ") || undefined
                                }
                                aria-invalid={bodyTooLong || undefined}
                                id={`${titleId}-body`}
                                onChange={(event) => setEditing((current) => (current === null ? current : { ...current, body: event.target.value }))}
                                readOnly={bodyLocked || actions.edit.isPending}
                                rows={8}
                                value={editing?.body ?? ""}
                            />
                            {bodyLocked && (
                                <p className="text-muted-foreground text-xs" id={`${titleId}-body-note`}>
                                    {t`${hostLabel} shortened this description, so it cannot be edited here. The title can still change.`}
                                </p>
                            )}
                            {bodyTooLong && (
                                <p className="text-destructive text-xs" id={`${titleId}-body-note`} role="alert">
                                    {t`A description is at most ${i18n.number(MAX_BODY)} characters.`}
                                </p>
                            )}
                        </div>
                    </div>
                    <StatusMessage className="text-muted-foreground mx-6 text-xs" id={`${titleId}-stale`}>
                        {stale && t`Saving waits for the latest state of this ${requestNoun}.`}
                    </StatusMessage>
                    {changedOnHost && (
                        <Alert className="mx-6" id={`${titleId}-changed`} role="alert" variant="destructive">
                            <AlertTitle>{t`Changed on ${hostLabel}`}</AlertTitle>
                            <AlertDescription>
                                <p>
                                    {editing !== null && bodyTruncated && bodyConflicts(editing) && !titleConflicts(editing)
                                        ? t`${hostLabel} now shortens this description, so your description cannot be saved here. The title can still be saved.`
                                        : t`The title or description changed on ${hostLabel} while you were editing. Saving now would replace the newer text.`}
                                </p>
                                <div
                                    className="mt-2 flex flex-wrap gap-2"
                                    onBlur={() => {
                                        choiceFocused.current = false;
                                    }}
                                    onFocus={() => {
                                        choiceFocused.current = true;
                                    }}
                                >
                                    <Button onClick={() => rebase(true)} size="sm" variant="outline">
                                        {t`Keep my text`}
                                    </Button>
                                    <Button onClick={() => rebase(false)} size="sm" variant="outline">
                                        {t`Use the latest text`}
                                    </Button>
                                </div>
                            </AlertDescription>
                        </Alert>
                    )}
                    {descriptionUnsent && (
                        <Alert className="mx-6" id={`${titleId}-body-unsent`} role="alert" variant="destructive">
                            <AlertDescription>
                                {t`The description was not saved: ${hostLabel} shortened it, so it cannot be sent from here. Copy your text if you need it, then select Cancel to close.`}
                            </AlertDescription>
                        </Alert>
                    )}
                    {titleUnconfirmed !== null && (
                        <Alert className="mx-6" id={`${titleId}-title-unconfirmed`} role="alert" variant="destructive">
                            <AlertDescription>{titleUnconfirmed}</AlertDescription>
                        </Alert>
                    )}
                    {editProblem !== null && (
                        <Alert className="mx-6" role="alert" variant="destructive">
                            <AlertTitle>{t`Not changed`}</AlertTitle>
                            <AlertDescription>{editProblem}</AlertDescription>
                        </Alert>
                    )}
                    <DialogFooter>
                        <DialogClose render={<Button variant="outline" />}>{t`Cancel`}</DialogClose>
                        <DialogAction
                            aria-describedby={
                                [stale && `${titleId}-stale`, changedOnHost && `${titleId}-changed`].filter((id): id is string => id !== false).join(" ") ||
                                undefined
                            }
                            disabled={titleProblem || bodyTooLong || actions.edit.isPending || stale || changedOnHost}
                            focusableWhenDisabled
                            onClick={saveEdit}
                            shortcut="mod-enter"
                        >
                            {actions.edit.isPending ? t`Saving…` : t`Save`}
                        </DialogAction>
                    </DialogFooter>
                </DialogPopup>
            </Dialog>
        </>
    );
};

export default EditPullRequestAction;

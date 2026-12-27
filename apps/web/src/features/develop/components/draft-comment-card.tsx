"use client";

import { useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import type { ReactNode } from "react";
import { use, useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { ComposerForm, useSaveFailedMessage } from "./comment-composer";
import { createDraftEditStore, DraftEditsContext } from "./draft-edits";

/** A comment in the draft, posted with the rest of the review on submit. Editable until then. */
const DraftCommentCard = ({
    body,
    editKey,
    locked,
    onDelete,
    onEdit,
    place,
}: {
    body: string;
    /** Names this comment's edit in the list's shared edits, which outlive the card when a push moves it. */
    editKey: string;
    locked: boolean;
    onDelete: () => Promise<string | null>;
    onEdit: (body: string) => Promise<string | null>;
    /** The lines it covers, when they are several. */
    place?: ReactNode;
}) => {
    const { t } = useLingui();
    const failedMessage = useSaveFailedMessage();
    const shared = use(DraftEditsContext);
    // Outside a files list nothing moves this card, so its edit lives in a store of its own.
    const [own] = useState(createDraftEditStore);
    const edits = shared ?? own;
    const subscribe = useCallback((listener: () => void) => edits.subscribe(editKey, listener), [edits, editKey]);
    const read = useCallback(() => edits.get(editKey), [edits, editKey]);
    const edit = useSyncExternalStore(subscribe, read, read);
    const [error, setError] = useState<string | null>(null);
    const editButton = useRef<HTMLButtonElement>(null);
    const card = useRef<HTMLDivElement>(null);
    // Cancelling ends the edit before the editor can hand its focus on, so the comment's own Edit button takes it once it is shown again (the card
    // itself when a locked review shows no Edit button, so focus stays in the review).
    const refocusEdit = useRef(false);
    const editing = edit !== undefined;

    useLayoutEffect(() => {
        if (editing || !refocusEdit.current) {
            return;
        }

        refocusEdit.current = false;
        (editButton.current ?? card.current)?.focus();
    }, [editing]);

    return (
        <div
            className="bg-surface-panel text-foreground border-border sticky left-0 mx-3 my-2 max-w-3xl space-y-2 rounded-xl border border-dashed p-3 font-sans text-sm whitespace-normal focus-visible:outline-2"
            ref={card}
            tabIndex={-1}
        >
            <Badge variant="outline">{t`Pending: posted when you submit the review`}</Badge>
            {place}
            {edit === undefined ? (
                <>
                    <p className="break-words whitespace-pre-wrap">{body}</p>
                    {!locked && (
                        <div className="flex gap-2">
                            <Button
                                onClick={() => {
                                    edits.open(editKey, body);
                                }}
                                ref={editButton}
                                size="sm"
                                variant="outline"
                            >
                                {t`Edit`}
                            </Button>
                            <Button
                                onClick={async () => {
                                    setError(await onDelete());
                                }}
                                size="sm"
                                variant="ghost"
                            >
                                {t`Delete`}
                            </Button>
                        </div>
                    )}
                </>
            ) : (
                <ComposerForm
                    body={edit.text}
                    error={edit.error}
                    label={t`Edit comment`}
                    onBodyChange={(next) => {
                        edits.change(editKey, next);
                    }}
                    onCancel={() => {
                        refocusEdit.current = true;
                        edits.close(editKey);
                    }}
                    onRelease={(control) => {
                        // A saved edit is gone from the store already, so no editor follows to take the focus: the Edit button does.
                        if (edits.get(editKey) === undefined) {
                            refocusEdit.current = true;

                            return;
                        }

                        edits.keepFocus(editKey, control);
                    }}
                    onSubmit={() => {
                        void edits.save(editKey, onEdit, failedMessage);
                    }}
                    pending={edit.pending}
                    submitLabel={t`Save`}
                    takeFocus={() => edits.takeFocus(editKey)}
                />
            )}
            {error !== null && (
                <p className="text-destructive text-xs" role="alert">
                    {error}
                </p>
            )}
        </div>
    );
};

export default DraftCommentCard;

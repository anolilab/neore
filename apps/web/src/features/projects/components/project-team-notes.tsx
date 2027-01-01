"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { PROJECT_NOTE_REFUSALS } from "@neore/backend/project-note-limits";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@neore/ui/components/alert-dialog";
import { Button } from "@neore/ui/components/button";
import { PlusIcon } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { TeamNoteRefusal } from "../lib/team-note-messages";
import { useTeamNoteRefusal } from "../lib/team-note-messages";
import type { TeamNote, TeamNoteDraft, TeamNoteList } from "../lib/team-notes";
import { draftFrom, emptyDraft, sameDraft, tooLong } from "../lib/team-notes";
import type { TeamNoteAction, TeamNoteActionButton } from "./team-note-entry";
import TeamNoteEntry from "./team-note-entry";
import TeamNoteForm from "./team-note-form";
import TeamNoteSharing from "./team-note-sharing";
import { StatusMessage } from "@neore/ui/components/status-message";

/** How often an open panel reads again: other members' writes reach no subscription (`NEVER_LIVE`). */
const REFRESH_MS = 60_000;

/** The form being filled in: what it started as, to tell whether closing would lose anything, and the button that opened it. */
interface OpenForm {
    draft: TeamNoteDraft;
    initial: TeamNoteDraft;
    openerId: string;
}

type Confirmed = "reject" | "retire" | "withdraw";

/**
 * The notes and decisions the members of an organization project share. What shows follows the caller's level as the backend
 * decides it: nothing at all without access, the entries to read, suggestions to send or to review, and for the owner the sharing
 * settings. `onDirtyChange` says whether an entry is being written and `onSavingChange` whether a change is on its way, which
 * cannot be called back; `blockedSaveRequest` counts the project saves refused for an open entry.
 */
const ProjectTeamNotes: FC<{
    blockedSaveRequest?: number;
    onDirtyChange?: (dirty: boolean) => void;
    onSavingChange?: (saving: boolean) => void;
    organizationId: string;
    projectId: string;
}> = ({ blockedSaveRequest = 0, onDirtyChange, onSavingChange, organizationId, projectId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const id = useId();
    const headingId = `${id}-heading`;
    const errorId = `${id}-error`;
    const submitId = `${id}-submit`;
    const formId = `${id}-form`;
    const blockedId = `${id}-blocked`;
    const refusalOf = useTeamNoteRefusal();
    const args = { projectId: projectId as Id<"projects"> };
    const { data, isError, refetch } = useQuery({
        ...crpc.project_notes.functions.listProjectNotes.queryOptions(args),
        refetchInterval: REFRESH_MS,
        refetchOnWindowFocus: true,
        staleTime: 0,
    });
    const options = { networkMode: "always" } as const;
    const create = useMutation({ ...crpc.project_notes.functions.createProjectNote.mutationOptions(), ...options });
    const decide = useMutation({ ...crpc.project_notes.functions.createProjectDecision.mutationOptions(), ...options });
    const suggest = useMutation({ ...crpc.project_notes.functions.suggestProjectNote.mutationOptions(), ...options });
    const update = useMutation({ ...crpc.project_notes.functions.updateProjectNote.mutationOptions(), ...options });
    const retire = useMutation({ ...crpc.project_notes.functions.retireProjectNote.mutationOptions(), ...options });
    const accept = useMutation({ ...crpc.project_notes.functions.acceptNoteSuggestion.mutationOptions(), ...options });
    const reject = useMutation({ ...crpc.project_notes.functions.rejectNoteSuggestion.mutationOptions(), ...options });
    const [form, setForm] = useState<OpenForm | null>(null);
    const [confirming, setConfirming] = useState<{ action: Confirmed; note: TeamNote } | null>(null);
    const [refusal, setRefusal] = useState<TeamNoteRefusal | undefined>(undefined);
    const [status, setStatus] = useState("");
    // Where focus goes once a form or a question closed; counted, so the same button is focused again.
    const [focus, setFocus] = useState({ count: 0, id: "" });

    // From the send until the list is read again: until then the form and the buttons still show what was there before.
    const [isBusy, setBusy] = useState(false);
    const inFlight = useRef(false);
    const isDirty = data !== null && form !== null && !sameDraft(form.draft, form.initial);

    useEffect(() => {
        onSavingChange?.(isBusy);
    }, [isBusy, onSavingChange]);

    useEffect(() => {
        onDirtyChange?.(isDirty);
    }, [isDirty, onDirtyChange]);

    useEffect(() => {
        if (focus.count === 0) {
            return;
        }

        // A button that went with its entry hands focus to the section's heading.
        const target = document.querySelector<HTMLElement>(`#${CSS.escape(focus.id)}`);

        (target ?? document.querySelector<HTMLElement>(`#${CSS.escape(headingId)}`))?.focus();
    }, [focus, headingId]);

    // Whether the project's save was refused for the entry being written; cleared once another form opens or this one closes.
    const [blocked, setBlocked] = useState(false);
    const [seenBlockedSave, setSeenBlockedSave] = useState(blockedSaveRequest);

    if (seenBlockedSave !== blockedSaveRequest) {
        setSeenBlockedSave(blockedSaveRequest);
        // The save may have been refused for another section's changes.
        setBlocked(isDirty);
    }

    // The request this section was mounted with is not its own.
    const handledBlockedSave = useRef(blockedSaveRequest);

    useEffect(() => {
        if (blockedSaveRequest === handledBlockedSave.current) {
            return;
        }

        handledBlockedSave.current = blockedSaveRequest;

        // Only for an unsaved entry: the save may have been refused for another section's changes.
        if (isDirty) {
            document.querySelector<HTMLElement>(`#${CSS.escape(submitId)}`)?.focus();
        }
    }, [blockedSaveRequest, isDirty, submitId]);

    const focusOn = (target: string) =>
        setFocus((current) => {
            return { count: current.count + 1, id: target };
        });

    /**
     * Runs a change, says how it went, and reads the list again either way: a refusal often means it moved on. One at a time:
     * `undefined` for a change asked for while another is on its way.
     */
    const write = async (change: () => Promise<unknown>, done = "") => {
        if (inFlight.current) {
            return undefined;
        }

        inFlight.current = true;
        setBusy(true);
        setRefusal(undefined);
        setStatus("");

        let refused: TeamNoteRefusal | undefined;

        try {
            await change();
            setStatus(done);
        } catch (error) {
            refused = refusalOf(error);
            setRefusal(refused);
        }

        const read = await refetch();

        inFlight.current = false;
        setBusy(false);

        return { notes: read.data?.notes, refused };
    };

    const heading = (
        <h3 className="text-sm font-medium" id={headingId} tabIndex={-1}>
            {t`Team notes`}
        </h3>
    );
    const alert = refusal && (
        <p className="text-destructive text-sm" id={errorId} role="alert">
            {refusal.message}
        </p>
    );

    // No access, or none any more: no heading, count or setting. Only a refusal of the caller's own write stays said.
    if (data === null) {
        return alert ? <div className="border-border/50 border-t pt-5">{alert}</div> : null;
    }

    if (data === undefined) {
        return isError ? (
            <p className="text-destructive text-sm" role="alert">
                {t`Team notes could not be loaded.`}
            </p>
        ) : null;
    }

    const { level, manage, notes, settings } = data as TeamNoteList;
    const canCreate = manage || level === "edit";
    const canSuggest = !manage && (level === "suggest" || level === "edit");
    const active = notes.filter((note) => note.status === "active");
    const waiting = notes.filter((note) => note.status === "suggested");
    const activeById = new Map(active.map((note) => [note.id, note]));

    const open = (draft: TeamNoteDraft, openerId: string) => {
        // An entry being written is not thrown away by opening another.
        if (isDirty) {
            setBlocked(true);
            focusOn(submitId);

            return;
        }

        setBlocked(false);
        setRefusal(undefined);
        setStatus("");
        setForm({ draft, initial: draft, openerId });
    };

    const close = () => {
        if (form) {
            focusOn(form.openerId);
        }

        setForm(null);
        setBlocked(false);
        setRefusal(undefined);
    };

    /** Whether what `draft` replaces was retired or replaced since the form opened: it is then saved on its own. */
    const isTargetGone = ({ supersedesId }: TeamNoteDraft): boolean => {
        const target = activeById.get(supersedesId);

        return supersedesId !== "" && (target === undefined || target.superseded);
    };

    /** The control a refusal points at: the field it names, else the form's own save. */
    const fieldId = (field: string | undefined): string => {
        if (field === undefined) {
            return submitId;
        }

        return field === "decidedOn" ? `${formId}-date` : `${formId}-${field}`;
    };

    const refuse = (code: string, field: string) => {
        setRefusal(refusalOf({ data: { code, field } }));
        focusOn(fieldId(field));
    };

    const submit = async () => {
        if (!form || inFlight.current) {
            return;
        }

        const { draft, openerId } = form;
        const long = tooLong(draft);

        if (long) {
            refuse(long.code, long.field);

            return;
        }

        // A half-typed day reads as empty, which would be saved as today.
        if (document.querySelector<HTMLInputElement>(`#${CSS.escape(`${formId}-date`)}`)?.validity.badInput) {
            refuse(PROJECT_NOTE_REFUSALS.BAD_DATE, "decidedOn");

            return;
        }

        const { decidedOn, kind, mode, noteId, standing, startedFromId, supersedesId, version } = draft;
        const body = draft.body.trim();
        const title = draft.title.trim();
        const why = draft.why.trim();
        const decision = {
            ...(decidedOn !== "" && { decidedOn }),
            ...(standing && { standing }),
        };
        const replaces = supersedesId === "" || isTargetGone(draft) ? {} : { supersedesId: supersedesId as Id<"projectNotes"> };
        // `null` says the text was started from no entry; a write that says nothing counts as copied from someone else.
        const origin = { startedFromId: startedFromId === undefined ? null : (startedFromId as Id<"projectNotes">) };
        const send = async (): Promise<unknown> => {
            if (mode === "edit") {
                return await update.mutateAsync({
                    ...args,
                    body,
                    noteId: noteId as Id<"projectNotes">,
                    title,
                    ...(version !== undefined && { updatedAt: version }),
                    ...(kind === "decision" && { why }),
                });
            }

            if (mode === "suggest") {
                return await suggest.mutateAsync({ ...args, ...origin, ...replaces, body, kind, title, ...(kind === "decision" && { ...decision, why }) });
            }

            if (kind === "decision") {
                return await decide.mutateAsync({ ...args, ...origin, ...replaces, ...decision, body, title, why });
            }

            return await create.mutateAsync({ ...args, ...origin, body, title });
        };
        const result = await write(send, mode === "suggest" ? t`Suggestion sent.` : t`Saved.`);

        if (!result) {
            return;
        }

        if (!result.refused) {
            setForm(null);
            focusOn(openerId);

            return;
        }

        // The newer text now shows above the form; a second save is then a choice to replace it.
        const fresh = result.refused.conflict ? result.notes?.find((note) => note.id === noteId) : undefined;

        if (fresh) {
            setForm((current) => current && { ...current, draft: { ...current.draft, version: fresh.updatedAt } });
        }

        focusOn(fieldId(result.refused.field));
    };

    const acceptSuggestion = (note: TeamNote) => {
        const replaced = note.supersedesId === undefined ? undefined : activeById.get(note.supersedesId);

        const openerId = `${id}-${note.id}-accept`;

        write(
            async () =>
                await accept.mutateAsync({
                    ...args,
                    noteId: note.id as Id<"projectNotes">,
                    // The versions on screen: either changed since is refused.
                    updatedAt: note.updatedAt,
                    ...(replaced && { replacedUpdatedAt: replaced.updatedAt }),
                }),
            t`Suggestion accepted.`,
        )
            .then((result) => result && focusOn(result.refused ? openerId : headingId))
            .catch(() => undefined);
    };

    const onAction = (action: TeamNoteAction, note: TeamNote) => {
        const openerId = `${id}-${note.id}-${action}`;

        switch (action) {
            case "accept": {
                acceptSuggestion(note);
                break;
            }
            case "edit": {
                open(draftFrom(note, "edit"), openerId);
                break;
            }
            case "replace": {
                open(draftFrom(note, "create"), openerId);
                break;
            }
            case "suggest-change": {
                open(draftFrom(note, "suggest"), openerId);
                break;
            }
            default: {
                setConfirming({ action, note });
            }
        }
    };

    const confirmed = () => {
        if (!confirming) {
            return;
        }

        const { action, note } = confirming;
        const target = { ...args, noteId: note.id as Id<"projectNotes"> };
        const done = { reject: t`Suggestion rejected.`, retire: t`Retired.`, withdraw: t`Suggestion withdrawn.` };

        setConfirming(null);
        write(async () => await (action === "reject" ? reject.mutateAsync(target) : retire.mutateAsync(target)), done[action])
            .then(() => focusOn(headingId))
            .catch(() => undefined);
    };

    const actionsOn = (note: TeamNote): TeamNoteActionButton[] => {
        const own = note.authorLabel === "you";
        const actions: (TeamNoteActionButton | false)[] =
            note.status === "suggested"
                ? [
                      note.canAccept && { action: "accept", label: t`Accept` },
                      canCreate && !own && { action: "reject", label: t`Reject` },
                      note.canChange && { action: "edit", label: t`Edit` },
                      own && note.canRetire && { action: "withdraw", label: t`Withdraw` },
                  ]
                : [
                      note.canChange && { action: "edit", label: t`Edit` },
                      note.kind === "decision" && !note.superseded && (manage || (level === "edit" && own)) && { action: "replace", label: t`Replace` },
                      canSuggest && !note.superseded && (level === "suggest" || !own) && { action: "suggest-change", label: t`Suggest a change` },
                      note.canRetire && { action: "retire", label: t`Retire` },
                  ];

        return actions.filter((action): action is TeamNoteActionButton => action !== false);
    };

    const replacesLine = (note: TeamNote): string | undefined => {
        if (note.status !== "suggested" || note.supersedesId === undefined) {
            return undefined;
        }

        const replaced = activeById.get(note.supersedesId)?.title;

        return replaced === undefined ? t`Replaces an entry that is no longer there.` : t`Replaces: ${replaced}`;
    };

    /** Why a reviewer is offered no accept. */
    const hintOn = (note: TeamNote): string | undefined => {
        if (note.status !== "suggested" || note.canAccept || !canCreate) {
            return undefined;
        }

        const target = note.supersedesId === undefined ? undefined : activeById.get(note.supersedesId);

        return note.authorLabel === "you" && target && !target.superseded ? t`Someone else has to accept your change.` : t`This can no longer be accepted.`;
    };

    const headingOf = ({ kind, mode, supersedesId }: TeamNoteDraft): string => {
        const changed = activeById.get(supersedesId)?.title;

        if (mode === "suggest" && changed !== undefined) {
            return t`Suggest a change to ${changed}`;
        }

        if (mode === "edit") {
            return kind === "decision" ? t`Edit decision` : t`Edit note`;
        }

        if (mode === "suggest") {
            return kind === "decision" ? t`Suggest a decision` : t`Suggest a note`;
        }

        return kind === "decision" ? t`Add a decision` : t`Add a note`;
    };

    // A decision offered for replacement: any current one for a suggestion, the caller's own (the owner: any) for a direct write.
    const replaceable = active.filter(
        (note) => note.kind === "decision" && !note.superseded && (form?.draft.mode === "suggest" || manage || note.authorLabel === "you"),
    );
    const entries = (list: TeamNote[], label: string) => (
        <ul aria-label={label} className="space-y-3">
            {list.map((note) => {
                const hint = hintOn(note);
                const replaces = replacesLine(note);

                return (
                    <TeamNoteEntry
                        actions={actionsOn(note)}
                        disabled={isBusy}
                        idPrefix={id}
                        key={note.id}
                        note={note}
                        onAction={onAction}
                        {...(hint !== undefined && { hint })}
                        {...(replaces !== undefined && { replaces })}
                    />
                );
            })}
        </ul>
    );
    const addButton = (kind: TeamNote["kind"], mode: "create" | "suggest", label: string) => {
        const buttonId = `${id}-${mode}-${kind}`;

        return (
            <Button disabled={isBusy} id={buttonId} onClick={() => open(emptyDraft(kind, mode), buttonId)} size="sm" type="button" variant="outline">
                <PlusIcon aria-hidden="true" className="size-4" />
                {label}
            </Button>
        );
    };
    const confirmTexts = {
        reject: { action: t`Reject`, title: t`Reject this suggestion?` },
        retire: { action: t`Retire`, title: t`Retire this entry?` },
        withdraw: { action: t`Withdraw`, title: t`Withdraw this suggestion?` },
    };
    const confirmText = confirmTexts[confirming?.action ?? "retire"];

    return (
        <section aria-labelledby={headingId} className="border-border/50 space-y-4 border-t pt-5">
            <div className="space-y-1">
                {heading}
                <p className="text-muted-foreground text-xs">{t`Notes and decisions for everyone who works on this project. Chats in this project read them.`}</p>
            </div>
            {manage && settings && (
                <TeamNoteSharing
                    busy={isBusy}
                    organizationId={organizationId}
                    projectId={projectId}
                    settings={settings}
                    write={(change) => {
                        write(change).catch(() => undefined);
                    }}
                />
            )}
            {active.length > 0 ? entries(active, t`Notes and decisions`) : <p className="text-muted-foreground text-sm">{t`No notes or decisions yet.`}</p>}
            {data.truncated && <p className="text-muted-foreground text-xs">{t`Only the newest entries are shown.`}</p>}
            {waiting.length > 0 && (
                <div className="space-y-2">
                    <h4 className="text-sm font-medium">{canCreate ? t`Waiting for review` : t`Your suggestions`}</h4>
                    {entries(waiting, t`Suggestions`)}
                </div>
            )}
            {form ? (
                <TeamNoteForm
                    describedBy={blocked && isDirty ? blockedId : undefined}
                    draft={form.draft}
                    errorId={errorId}
                    heading={headingOf(form.draft)}
                    id={formId}
                    invalid={refusal?.field}
                    isSaving={isBusy}
                    key={form.openerId}
                    onCancel={close}
                    onChange={(draft) => setForm({ ...form, draft })}
                    onSubmit={() => {
                        submit().catch(() => undefined);
                    }}
                    replaceable={replaceable}
                    submitId={submitId}
                    targetGone={isTargetGone(form.draft)}
                />
            ) : (
                <div className="flex flex-wrap gap-2">
                    {canCreate && addButton("note", "create", t`Add note`)}
                    {canCreate && addButton("decision", "create", t`Add decision`)}
                    {canSuggest && !canCreate && addButton("note", "suggest", t`Suggest note`)}
                    {canSuggest && !canCreate && addButton("decision", "suggest", t`Suggest decision`)}
                </div>
            )}
            <StatusMessage className="text-destructive text-sm" id={blockedId}>
                {blocked && isDirty && t`Save or cancel your team note first.`}
            </StatusMessage>
            {alert}
            {/* Kept mounted, so a screen reader announces each change. */}
            <p className="sr-only" role="status">
                {status}
            </p>
            <AlertDialog onOpenChange={(isOpen) => !isOpen && setConfirming(null)} open={confirming !== null}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{confirmText.title}</AlertDialogTitle>
                        <AlertDialogDescription>{t`It is removed for everyone and cannot be brought back.`}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>{t`Cancel`}</AlertDialogCancel>
                        <AlertDialogAction onClick={confirmed} variant="destructive">
                            {confirmText.action}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </section>
    );
};

export default ProjectTeamNotes;

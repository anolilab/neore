"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ArchivedRetentionDays } from "@neore/ai/organization-policy";
import { ARCHIVED_RETENTION_DAYS, isArchivedRetentionDays } from "@neore/ai/organization-policy";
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
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useId, useState } from "react";

import shownChatTitle from "@/features/chat/lib/shown-chat-title";
import type { RetentionPreview } from "@/features/settings/lib/archived-retention-preview";

/** "Never", then the times there are. */
const RETENTION_CHOICES = [0, ...ARCHIVED_RETENTION_DAYS];

const asDays = (value: string | null): ArchivedRetentionDays | null => {
    const days = Number(value);

    return isArchivedRetentionDays(days) ? days : null;
};

interface RetentionPreviewTextProps {
    preview: RetentionPreview;
}

/** What the window would delete: the number, then the titles there are to show. */
const RetentionPreviewText: FC<RetentionPreviewTextProps> = ({ preview }) => {
    const { t } = useLingui();
    const { complete, count, locked, titles } = preview;

    if (count === 0 && complete) {
        return <p>{t`No archived chat is that old yet. Nothing would be deleted now.`}</p>;
    }

    const more = count - locked - titles.length;
    // Inside `t`: a bare `plural()` compiles to the global i18n, which this app never activates.
    /* eslint-disable no-restricted-syntax -- the macro compiles these to messages, not string conversions */
    const total = complete
        ? t`${plural(count, { one: "# archived chat would be deleted.", other: "# archived chats would be deleted." })}`
        : t`${plural(count, { one: "At least # archived chat would be deleted.", other: "At least # archived chats would be deleted." })}`;
    const unlisted = t`${plural(more, { one: "And # more.", other: "And # more." })}`;
    const lockedNote = t`${plural(locked, { one: "# of them is locked and not named here.", other: "# of them are locked and not named here." })}`;
    /* eslint-enable no-restricted-syntax */

    return (
        <div className="space-y-2">
            <p className="font-medium">{total}</p>
            {titles.length > 0 && (
                // Scrolls by itself, so it takes focus for the keyboard.
                <ul
                    aria-label={t`Chats that would be deleted`}
                    className="border-border max-h-48 list-disc space-y-1 overflow-y-auto rounded-md border py-2 pr-3 pl-7 text-sm"
                    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region has to be reachable without a mouse
                    tabIndex={0}
                >
                    {titles.map((chat) => (
                        <li className="break-words" dir="auto" key={chat.threadId}>
                            {shownChatTitle(chat.title, t`New chat`) ?? t`Untitled chat`}
                        </li>
                    ))}
                </ul>
            )}
            {more > 0 && <p className="text-muted-foreground text-sm">{unlisted}</p>}
            {locked > 0 && <p className="text-muted-foreground text-sm">{lockedNote}</p>}
        </div>
    );
};

interface ArchivedRetentionControlProps {
    /** The stored window, `null` for never. */
    days: ArchivedRetentionDays | null;
    description: string;
    isDisabled?: boolean;
    label: string;
    /** Counts what a window would delete now. Asked each time one is picked, before anything is saved. */
    loadPreview: (days: ArchivedRetentionDays) => Promise<RetentionPreview>;
    /** Saves the choice; the dialog stays open while it runs and when it fails. */
    onSave: (days: ArchivedRetentionDays | null) => Promise<boolean>;
    /** Keeps the answers of one place (the person's chats, an organization's) apart in the cache. */
    scope: string;
}

/**
 * The choice "Delete archived chats after": never, 30, 90 or 365 days. "Never" is saved at once. A window is saved only from a dialog that has
 * shown what it would delete now, so Confirm stays off until the count is there.
 */
const ArchivedRetentionControl: FC<ArchivedRetentionControlProps> = ({ days, description, isDisabled = false, label, loadPreview, onSave, scope }) => {
    const { t } = useLingui();
    const id = useId();
    const [picked, setPicked] = useState<ArchivedRetentionDays | null>(null);
    const [isSaving, setIsSaving] = useState(false);

    const preview = useQuery({
        gcTime: 0,
        queryFn: picked === null ? skipToken : async () => await loadPreview(picked),
        queryKey: ["archived-retention-preview", scope, picked],
        // The person's own titles: read for this dialog and dropped with it.
        staleTime: 0,
    });

    const labelOf = (value: number) => (value === 0 ? t`Never` : t`${value} days`);

    const save = async (next: ArchivedRetentionDays | null) => {
        setIsSaving(true);

        const isSaved = await onSave(next);

        setIsSaving(false);

        if (isSaved) {
            setPicked(null);
        }
    };

    const choose = (value: string | null) => {
        const next = asDays(value);

        if (next === days) {
            return;
        }

        if (next === null) {
            void save(null);
        } else {
            setPicked(next);
        }
    };

    return (
        <div className="space-y-2">
            <Label className="text-base font-medium" htmlFor={id}>
                {label}
            </Label>
            <p className="text-muted-foreground text-sm" id={`${id}-description`}>
                {description}
            </p>
            <Select disabled={isDisabled || isSaving} onValueChange={choose} value={String(days ?? 0)}>
                <SelectTrigger aria-describedby={`${id}-description`} id={id}>
                    <SelectValue>{(value: string | null) => labelOf(Number(value))}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                    {RETENTION_CHOICES.map((choice) => (
                        <SelectItem key={choice} value={String(choice)}>
                            {labelOf(choice)}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>

            <AlertDialog
                onOpenChange={(open) => {
                    if (!open && !isSaving) {
                        setPicked(null);
                    }
                }}
                open={picked !== null}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{t`Delete archived chats after ${picked ?? 0} days?`}</AlertDialogTitle>
                        <AlertDialogDescription>
                            {t`Deleted chats cannot be recovered. A notice comes first, and nothing is deleted until a week after it. Pinned chats, chats you keep and chats still in use are never deleted.`}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <div aria-busy={preview.isPending} aria-live="polite" className="text-sm">
                        {preview.isPending && <p>{t`Counting the chats that would be deleted…`}</p>}
                        {preview.isError && (
                            <p className="text-destructive" role="alert">
                                {t`The chats could not be counted, so this cannot be turned on now. Try again.`}
                            </p>
                        )}
                        {preview.isSuccess && <RetentionPreviewText preview={preview.data} />}
                    </div>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={isSaving}>{t`Cancel`}</AlertDialogCancel>
                        <AlertDialogAction
                            aria-busy={isSaving}
                            disabled={isSaving || !preview.isSuccess}
                            onClick={(event) => {
                                // The dialog closes once the choice is saved, not on the press.
                                event.preventDefault();
                                void save(picked);
                            }}
                        >
                            {t`Turn on`}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
};

export default ArchivedRetentionControl;

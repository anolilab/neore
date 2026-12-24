import { useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { formatDate } from "@neore/ui/utils/locale-format";
import type { FC } from "react";

import type { TeamNote } from "../lib/team-notes";

export type TeamNoteAction = "accept" | "edit" | "reject" | "replace" | "retire" | "suggest-change" | "withdraw";

export interface TeamNoteActionButton {
    action: TeamNoteAction;
    label: string;
}

/**
 * One note, decision or suggestion with the actions the caller may take on it. `idPrefix` names its buttons, so focus can return
 * to the one that opened a form.
 */
const TeamNoteEntry: FC<{
    actions: TeamNoteActionButton[];
    disabled: boolean;
    hint?: string;
    idPrefix: string;
    note: TeamNote;
    onAction: (action: TeamNoteAction, note: TeamNote) => void;
    replaces?: string;
}> = ({ actions, disabled, hint, idPrefix, note, onAction, replaces }) => {
    const { i18n, t } = useLingui();
    const authors = { former: t`A former member`, owner: t`Project owner`, teammate: t`A teammate`, you: t`You` };
    const { title, why } = note;
    const decidedOn = note.decidedOn === undefined ? "" : formatDate(`${note.decidedOn}T00:00:00Z`, i18n.locale, { dateStyle: "medium", timeZone: "UTC" });

    return (
        <li aria-label={title} className="space-y-2 rounded-md border p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium break-words">{title}</span>
                {note.kind === "decision" && <Badge variant="outline">{t`Decision`}</Badge>}
                {note.standing && <Badge variant="outline">{t`Standing`}</Badge>}
                {note.superseded && <Badge variant="secondary">{t`Replaced`}</Badge>}
            </div>
            <p className="break-words whitespace-pre-wrap">{note.body}</p>
            {why !== undefined && <p className="text-muted-foreground break-words whitespace-pre-wrap">{t`Why: ${why}`}</p>}
            <p className="text-muted-foreground text-xs">
                {authors[note.authorLabel]}
                {decidedOn && ` · ${t`Decided on ${decidedOn}`}`}
            </p>
            {replaces !== undefined && <p className="text-muted-foreground text-xs">{replaces}</p>}
            {hint !== undefined && <p className="text-muted-foreground text-xs">{hint}</p>}
            {actions.length > 0 && (
                <div className="flex flex-wrap gap-2">
                    {actions.map(({ action, label }) => (
                        <Button
                            aria-label={`${label}: ${title}`}
                            disabled={disabled}
                            id={`${idPrefix}-${note.id}-${action}`}
                            key={action}
                            onClick={() => onAction(action, note)}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            {label}
                        </Button>
                    ))}
                </div>
            )}
        </li>
    );
};

export default TeamNoteEntry;

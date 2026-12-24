/** How the team notes' levels and refused writes read, in the person's language. */
import { useLingui } from "@lingui/react/macro";
import type { ProjectNoteRefusal } from "@neore/backend/project-note-limits";
import { NOTE_BODY_MAX_BYTES, NOTE_TITLE_MAX_BYTES, NOTE_WHY_MAX_BYTES, PROJECT_NOTE_REFUSALS } from "@neore/backend/project-note-limits";
import { formatNumber } from "@neore/ui/utils/locale-format";

import { getLocalizedError } from "@/features/auth/lib/utilities";

import type { TeamNoteLevel } from "./team-notes";

export const useTeamNoteLevelLabels = (): Record<TeamNoteLevel, string> => {
    const { t } = useLingui();

    return { edit: t`Read, write and review`, hidden: t`No access`, read: t`Read`, suggest: t`Read and suggest` };
};

/** A refused write: what to say, and the form field it names when it names one. */
export interface TeamNoteRefusal {
    /** The row moved on since it was read. */
    conflict?: boolean;
    field?: string;
    message: string;
}

export const useTeamNoteRefusal = (): ((error: unknown) => TeamNoteRefusal) => {
    const { i18n, t } = useLingui();

    return (error: unknown): TeamNoteRefusal => {
        const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown; field?: unknown } };
        const titleLimit = formatNumber(NOTE_TITLE_MAX_BYTES, i18n.locale);
        const bodyLimit = formatNumber(NOTE_BODY_MAX_BYTES, i18n.locale);
        const whyLimit = formatNumber(NOTE_WHY_MAX_BYTES, i18n.locale);
        const texts: Record<ProjectNoteRefusal, string> = {
            [PROJECT_NOTE_REFUSALS.ACTIVE_CAP]: t`This project holds as many notes and decisions as it can. Retire one first.`,
            [PROJECT_NOTE_REFUSALS.AUTHOR_SUGGESTION_CAP]: t`You have as many suggestions waiting as you can. Withdraw one first.`,
            [PROJECT_NOTE_REFUSALS.BAD_DATE]: t`Choose a day that is not in the future.`,
            [PROJECT_NOTE_REFUSALS.BAD_SUPERSEDES]: t`The entry this replaces was retired or already replaced.`,
            [PROJECT_NOTE_REFUSALS.BODY_MISSING]: t`Write the text.`,
            [PROJECT_NOTE_REFUSALS.BODY_TOO_LONG]: t`The text is too long. The limit is ${bodyLimit} bytes.`,
            [PROJECT_NOTE_REFUSALS.CONTROL_CHARACTERS]: t`The text holds a character that cannot be saved.`,
            [PROJECT_NOTE_REFUSALS.DECISION_CAP]: t`This project holds as many decisions as it can. Retire one first.`,
            [PROJECT_NOTE_REFUSALS.DECISION_IMMUTABLE]: t`A decision cannot be changed. Replace it with a newer one.`,
            [PROJECT_NOTE_REFUSALS.FRAME_TEXT]: t`The text holds wording that is reserved for team notes. Reword it.`,
            [PROJECT_NOTE_REFUSALS.SECRET]: t`This looks like it holds a secret. Remove it and save again.`,
            [PROJECT_NOTE_REFUSALS.STANDING_CAP]: t`This project holds as many standing decisions as it can.`,
            [PROJECT_NOTE_REFUSALS.STATE_STALE]: t`The project's owner has to turn sharing on again first.`,
            [PROJECT_NOTE_REFUSALS.SUGGESTION_CAP]: t`This project has as many suggestions waiting as it can.`,
            [PROJECT_NOTE_REFUSALS.TITLE_MISSING]: t`Give it a title.`,
            [PROJECT_NOTE_REFUSALS.TITLE_TOO_LONG]: t`The title is too long. The limit is ${titleLimit} bytes.`,
            [PROJECT_NOTE_REFUSALS.WHY_MISSING]: t`Say why it was decided.`,
            [PROJECT_NOTE_REFUSALS.WHY_TOO_LONG]: t`The reason is too long. The limit is ${whyLimit} bytes.`,
        };
        const named = texts[data?.code as ProjectNoteRefusal];

        if (named) {
            return { message: named, ...(typeof data?.field === "string" && { field: data.field }) };
        }

        if (code === "CONFLICT") {
            return { conflict: true, message: t`This was changed meanwhile. Check it and try again.` };
        }

        if (code === "FORBIDDEN" || code === "NOT_FOUND") {
            return { message: t`You can no longer do that with these team notes.` };
        }

        return { message: getLocalizedError({ error, t }) };
    };
};

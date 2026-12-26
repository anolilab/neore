"use client";

/**
 * What the approval card of an `updateProject` call shows: the exact change to the project, from the saved call's own input, which
 * the backend stores as written (`projects/agent-update-input.ts`).
 */

import { useLingui } from "@lingui/react/macro";
import type { ProjectUpdateInput } from "@neore/backend/project-agent-update-input";
import type { FC } from "react";

import { spelled, UNSEEN_BLOCK, UnseenText } from "../host/unseen-text";

const isText = (value: unknown): value is string => typeof value === "string";

/** The saved call's input as a project change, or `null` when it is not one (a card never guesses). */
export const readProjectUpdateInput = (input: unknown): ProjectUpdateInput | null => {
    const { addInstructions, description, editInstructions, name } = (input ?? {}) as Partial<ProjectUpdateInput>;

    if (isText(addInstructions?.title) && isText(addInstructions.text)) {
        return { addInstructions };
    }

    if (isText(editInstructions?.oldText) && isText(editInstructions.newText)) {
        return { editInstructions };
    }

    return isText(name) || isText(description) ? { ...(isText(description) && { description }), ...(isText(name) && { name }) } : null;
};

const Passage: FC<{ label: string; text: string }> = ({ label, text }) => (
    <div>
        <p className="text-muted-foreground">
            <UnseenText kind="prose" text={label} />
        </p>
        {/* Focusable so a keyboard user can scroll the whole text before approving it. */}
        <pre
            aria-label={spelled(label, "prose")}
            className={`surface-well max-h-64 overflow-auto rounded-lg p-2 font-mono text-xs whitespace-pre-wrap ${UNSEEN_BLOCK.className}`}
            dir={UNSEEN_BLOCK.dir}
            role="region"
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region needs keyboard focus
            tabIndex={0}
        >
            <UnseenText kind="prose" text={text} />
        </pre>
    </div>
);

const ProjectUpdateDetails: FC<{ isOwner: boolean; update: ProjectUpdateInput }> = ({ isOwner, update }) => {
    const { t } = useLingui();
    const { addInstructions, description, editInstructions, name } = update;

    if (!isOwner) {
        return <p className="text-muted-foreground mt-2 text-sm">{t`A change to the project is waiting for the chat owner to approve.`}</p>;
    }

    return (
        <div className="mt-2 space-y-2 text-sm">
            {(name !== undefined || description !== undefined) && (
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                    {name !== undefined && (
                        <>
                            <dt className="text-muted-foreground">{t`Name`}</dt>
                            <dd className="break-words">
                                <UnseenText kind="prose" text={name} />
                            </dd>
                        </>
                    )}
                    {description !== undefined && (
                        <>
                            <dt className="text-muted-foreground">{t`Description`}</dt>
                            <dd className="break-words whitespace-pre-wrap">
                                {description ? <UnseenText kind="prose" text={description} /> : t`The description is removed.`}
                            </dd>
                        </>
                    )}
                </dl>
            )}
            {addInstructions && <Passage label={t`New instructions: ${addInstructions.title}`} text={addInstructions.text} />}
            {editInstructions && (
                <>
                    <Passage label={t`Text to replace`} text={editInstructions.oldText} />
                    {editInstructions.newText === "" ? <p>{t`This text is removed.`}</p> : <Passage label={t`New text`} text={editInstructions.newText} />}
                </>
            )}
            {(addInstructions || editInstructions) && (
                <p className="text-muted-foreground text-xs">{t`Every chat of the project follows its instructions from the next message on.`}</p>
            )}
        </div>
    );
};

export default ProjectUpdateDetails;

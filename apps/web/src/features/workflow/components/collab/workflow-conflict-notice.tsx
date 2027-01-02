import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";
import { useEffect, useRef } from "react";

import type { ConflictKind } from "../../utils/graph-sync";

export interface ConflictRow {
    id: string;
    kind: ConflictKind;
    label: string;
    /** The other side removed the step. */
    theirsRemoved: boolean;
}

interface WorkflowConflictNoticeProps {
    conflicts: ReadonlyArray<ConflictRow>;
    onChoose: (id: string, choice: "mine" | "theirs") => void;
    /** The last choice was made: where the focus goes, since the row it was on is gone (the step on the canvas, say). */
    onSettled?: (id: string) => void;
    /** Selects the step and brings it into view. */
    onShow?: (id: string) => void;
}

/**
 * Steps changed in two places at once. Nothing is lost: the canvas keeps the person's version and the other is held back until they choose,
 * while everything else goes on being saved. The live region stays on the page when there is nothing to say, so what is added to it is read.
 */
const WorkflowConflictNotice: FC<WorkflowConflictNoticeProps> = ({ conflicts, onChoose, onSettled, onShow }) => {
    const { t } = useLingui();
    const listRef = useRef<HTMLUListElement>(null);
    // The row that was answered and the one next to it: the focus was on a button that is gone when the row is.
    const answered = useRef<{ id: string; next: string | undefined } | undefined>(undefined);

    useEffect(() => {
        const last = answered.current;

        if (last === undefined || conflicts.some((row) => row.id === last.id)) {
            return;
        }

        answered.current = undefined;

        const target =
            last.next === undefined ? null : listRef.current?.querySelector<HTMLElement>(`[data-conflict="${CSS.escape(last.next)}"] [data-choice="mine"]`);

        if (target) {
            target.focus();
        } else {
            onSettled?.(last.id);
        }
    }, [conflicts, onSettled]);

    const choose = (id: string, choice: "mine" | "theirs"): void => {
        const index = conflicts.findIndex((row) => row.id === id);

        answered.current = { id, next: (conflicts[index + 1] ?? conflicts[index - 1])?.id };
        onChoose(id, choice);
    };

    const sentence = ({ kind, label, theirsRemoved }: ConflictRow): string => {
        if (kind === "removed") {
            return t`You removed “${label}”, but it was changed somewhere else.`;
        }

        if (kind === "group") {
            return t`“${label}” was put into a group that was removed somewhere else.`;
        }

        return theirsRemoved ? t`“${label}” was removed somewhere else, and you changed it.` : t`“${label}” was also changed somewhere else.`;
    };

    return (
        <div aria-live="polite" role="status">
            {conflicts.length > 0 && (
                <ul
                    aria-label={t`Steps changed in two places`}
                    className="border-border/50 bg-muted/40 flex max-h-[40vh] flex-col gap-1.5 overflow-y-auto border-b px-4 py-2 text-sm"
                    ref={listRef}
                >
                    {conflicts.map((row) => (
                        <li className="flex flex-wrap items-center gap-2" data-conflict={row.id} key={row.id}>
                            <p className="min-w-0 flex-1">
                                {sentence(row)} <span className="text-muted-foreground">{t`Nothing is lost until you choose.`}</span>
                            </p>
                            {onShow && (
                                <Button
                                    className="max-md:min-h-11"
                                    onClick={() => {
                                        onShow(row.id);
                                    }}
                                    size="sm"
                                    variant="ghost"
                                >
                                    {t`Show step`}
                                </Button>
                            )}
                            <Button
                                aria-label={t`Keep mine, for “${row.label}”`}
                                className="max-md:min-h-11"
                                data-choice="mine"
                                onClick={() => {
                                    choose(row.id, "mine");
                                }}
                                size="sm"
                                variant="outline"
                            >
                                {t`Keep mine`}
                            </Button>
                            <Button
                                aria-label={t`Use theirs, for “${row.label}”`}
                                className="max-md:min-h-11"
                                data-choice="theirs"
                                onClick={() => {
                                    choose(row.id, "theirs");
                                }}
                                size="sm"
                                variant="outline"
                            >
                                {t`Use theirs`}
                            </Button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
};

export default WorkflowConflictNotice;

"use client";

/**
 * The controls that undo one block, and what they are told by. Apart from `block-undo.tsx`, which asks the computer, so
 * that the diff viewer draws them without the chat and the backend: nothing is drawn where no provider stands.
 */

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";
import { createContext, use } from "react";

import { revealHidden } from "@/lib/reveal-hidden";

/** One block of a recorded file, as it is offered. */
export interface OfferedBlock {
    /** The first and the last line the block holds after the turn. */
    from: number;
    id: string;
    isUndone: boolean;
    path: string;
    to: number;
}

export interface BlockUndo {
    blocks: ReadonlyArray<OfferedBlock>;
    /** A block's call is on its way: one at a time, as the computer takes one restore at a time. */
    isBusy: boolean;
    /** What became of the latest one, where there is something to say. */
    said: { id: string; isRunning: boolean; text: string } | undefined;
    toggle: (block: OfferedBlock) => void;
}

export const BlockUndoContext = createContext<BlockUndo | undefined>(undefined);

/** The blocks of one file of a diff, each with its control. Nothing where no block of the file may be undone. */
export const BlockUndoRows: FC<{ path: string }> = ({ path }) => {
    const { t } = useLingui();
    const undo = use(BlockUndoContext);
    const blocks = undo?.blocks.filter((block) => block.path === path) ?? [];

    if (undo === undefined || blocks.length === 0) {
        return null;
    }

    const file = revealHidden(path).text;

    return (
        <ul aria-label={t`Changes of ${file} to undo`} className="border-border/50 divide-border/50 divide-y border-b">
            {blocks.map((block) => {
                const { from, to } = block;
                const where = from >= to ? t`Line ${from}` : t`Lines ${from} to ${to}`;
                const said = undo.said?.id === block.id ? undo.said : undefined;

                return (
                    <li className="flex flex-wrap items-center gap-x-2 px-3 py-1 text-xs" key={block.id}>
                        <span className="min-w-0 flex-1">
                            {where}
                            {block.isUndone && <span className="text-muted-foreground"> · {t`Undone`}</span>}
                        </span>
                        <Button
                            aria-label={block.isUndone ? t`Put back the change at ${where} of ${file}` : t`Undo the change at ${where} of ${file}`}
                            disabled={undo.isBusy}
                            onClick={() => undo.toggle(block)}
                            size="xs"
                            type="button"
                            variant="outline"
                        >
                            {block.isUndone ? t`Put back` : t`Undo`}
                        </Button>
                        {said && (
                            <span aria-live="polite" className="text-muted-foreground w-full" role={said.isRunning ? "status" : "alert"}>
                                {said.text}
                            </span>
                        )}
                    </li>
                );
            })}
        </ul>
    );
};

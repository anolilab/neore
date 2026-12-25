"use client";

/** The line the thread shows where a chat moved to its own worktree, or failed to: in the look of the agent-switch divider. */

import type { FC } from "react";

import useMoveCopy from "./move-copy";
import type { MoveNote } from "./move-plan";

const MoveNoteLine: FC<{ note: MoveNote }> = ({ note }) => {
    const copy = useMoveCopy();
    const text = note.outcome === "moved" ? copy.copiedNote(note.branch, note.copied) : copy.failedNote(note.branch);
    // The branch is set in code type: the text is cut at its first mention.
    const cut = note.branch === undefined ? -1 : text.indexOf(note.branch);
    const parts = note.branch !== undefined && cut !== -1 ? [text.slice(0, cut), text.slice(cut + note.branch.length)] : [text];

    return (
        <div aria-label={text} className="text-muted-foreground flex items-center gap-3 py-2 text-xs" role="separator">
            <span aria-hidden="true" className="bg-border h-px flex-1" />
            <span aria-hidden="true" className="max-w-[80%] text-center break-words">
                {parts[0]}
                {parts[1] !== undefined && <code className="font-mono">{note.branch}</code>}
                {parts[1]}
            </span>
            <span aria-hidden="true" className="bg-border h-px flex-1" />
        </div>
    );
};

export default MoveNoteLine;

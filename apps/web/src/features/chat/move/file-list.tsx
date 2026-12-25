"use client";

import type { FC } from "react";

import type { MoveChange } from "./move-plan";
import { splitPath } from "./move-plan";

/** One file of a plan as a list shows it: what changed, its path, and, when it stays, why. */
interface ListedFile {
    change: MoveChange;
    fate: "copied" | "stays";
    path: string;
    /** The reason in words. */
    reason?: string;
}

/** The files of a plan, one line each: the folders of a path may be long and wrap, the name stands out. */
const FileList: FC<{ changeText: (change: MoveChange) => string; files: ReadonlyArray<ListedFile>; label: string }> = ({ changeText, files, label }) => (
    <ul aria-label={label} className="divide-border divide-y">
        {files.map(({ change, fate, path, reason }) => {
            const { dir, name } = splitPath(path);

            return (
                <li className="flex items-baseline gap-3 py-1.5" key={`${fate}:${path}`}>
                    <span className="text-muted-foreground w-16 shrink-0 text-xs">{changeText(change)}</span>
                    <div className="min-w-0 flex-1">
                        <span className="block font-mono text-sm break-all" dir="ltr">
                            <span className="text-muted-foreground">{dir}</span>
                            <span className="font-medium">{name}</span>
                        </span>
                        {reason !== undefined && <span className="text-muted-foreground block text-xs">{reason}</span>}
                    </div>
                </li>
            );
        })}
    </ul>
);

export default FileList;

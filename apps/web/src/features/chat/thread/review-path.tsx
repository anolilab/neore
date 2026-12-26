import type { FC } from "react";

import { splitPath } from "@/features/chat/move/move-plan";

/**
 * A path on one line. When it does not fit, its folders are cut first, then its name, and never the line range; the text stays whole for a
 * screen reader and on hover. The path is the agent's text, so it is plain text.
 */
const ReviewPath: FC<{ path: string; range?: string }> = ({ path, range }) => {
    const { dir, name } = splitPath(path);
    const lines = range === undefined ? "" : `:${range}`;

    return (
        <span className="flex min-w-0 font-mono" dir="ltr" title={`${path}${lines}`}>
            {dir !== "" && <span className="min-w-0 shrink-[999] truncate">{dir}</span>}
            <span className="min-w-0 truncate">{name}</span>
            {lines !== "" && <span className="shrink-0">{lines}</span>}
        </span>
    );
};

export default ReviewPath;

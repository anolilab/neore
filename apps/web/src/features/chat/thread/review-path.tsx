import type { FC } from "react";

import { splitPath } from "@/features/chat/move/move-plan";
import { revealHidden } from "@/lib/reveal-hidden";

/**
 * A path on one line. When it does not fit, its folders are cut first, its name only once they are gone, and the line range never; the text
 * stays whole for a screen reader and on hover. The path is the agent's text, so it is plain text, with each character in it that draws nothing or
 * turns the reading direction written as its code point.
 */
const ReviewPath: FC<{ path: string; range?: string }> = ({ path, range }) => {
    const shown = revealHidden(path).text;
    const { dir, name } = splitPath(shown);
    const lines = range === undefined ? "" : `:${range}`;

    return (
        <span className="flex w-fit max-w-full min-w-0 font-mono" dir="ltr" title={`${shown}${lines}`}>
            {dir !== "" && <span className="min-w-0 truncate">{dir}</span>}
            <span className="flex max-w-full shrink-0">
                <span className="min-w-0 truncate">{name}</span>
                {lines !== "" && <span className="shrink-0">{lines}</span>}
            </span>
        </span>
    );
};

export default ReviewPath;

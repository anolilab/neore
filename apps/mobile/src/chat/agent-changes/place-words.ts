import { describeRange } from "@neore/client-runtime";

import { fill } from "../collections/text";
import { diffCommentsText } from "./comments-text";
import type { CommentPlace } from "./diff-comments-store";

/** Where a comment is, for the person: `src/a.ts:12-15`, or the whole file. */
export const placeWords = ({ path, range }: Pick<CommentPlace, "path" | "range">): string => {
    const text = diffCommentsText();

    return range ? `${path}:${describeRange(range, text.removed)}` : fill(text.wholeFile, { path });
};

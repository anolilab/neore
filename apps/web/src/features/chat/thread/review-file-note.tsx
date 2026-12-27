import { Trans } from "@lingui/react/macro";
import type { FC } from "react";

import type { TurnSinceReview } from "./changes-since-review";

/**
 * A file's line counts, and whether the review commented on it, at the end of the row they stand in. In the header of a diff they are two items
 * of a row that wraps on a phone, the counts first, so they stay beside the path; in a list they are one, and wrap together.
 */
const ReviewFileNote: FC<{ file: TurnSinceReview["files"][number]; inHeader?: boolean }> = ({ file, inHeader = false }) => {
    // The counts keep their order in a right-to-left page.
    const counts = (
        <span className="font-mono" dir="ltr">
            <span className="text-green-700 dark:text-green-400">+{file.added}</span> <span className="text-red-700 dark:text-red-400">−{file.removed}</span>
        </span>
    );
    const commented = file.commented && (
        <span className="text-muted-foreground shrink-0 text-xs">
            <Trans>Commented in the review</Trans>
        </span>
    );

    return inHeader ? (
        <>
            <span className="ms-auto shrink-0 text-xs">{counts}</span>
            {commented}
        </>
    ) : (
        <span className="ms-auto flex shrink-0 items-center gap-2">
            {commented}
            {counts}
        </span>
    );
};

export default ReviewFileNote;

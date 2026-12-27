import type { FC } from "react";
import { use } from "react";

import DiffFileNoteContext from "./diff-file-note-context";
import ReviewFileNote from "./review-file-note";

/** What is known of a file beside its diff. A component of its own, so a note that changes does not draw the file's lines again. */
const DiffFileNote: FC<{ path: string }> = ({ path }) => {
    const file = use(DiffFileNoteContext)?.find((candidate) => candidate.path === path);

    return file ? <ReviewFileNote file={file} inHeader /> : null;
};

export default DiffFileNote;

import { createContext } from "react";

import type { TurnSinceReview } from "./changes-since-review";

/** The files of the reply a diff belongs to, for the note in each file's header; none where a diff is shown by itself. */
const DiffFileNoteContext = createContext<TurnSinceReview["files"] | undefined>(undefined);

export default DiffFileNoteContext;

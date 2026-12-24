import type { RootNote } from "../types";

/** The note the settings view carries for one approved folder (why the sandbox cannot reach it), or nothing; the folder is approved either way. */
export const noteForRoot = (notes: ReadonlyArray<RootNote> | undefined, root: string): string | undefined => notes?.find((entry) => entry.path === root)?.note;

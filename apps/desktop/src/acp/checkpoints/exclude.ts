/** Largest file a checkpoint records. A bigger one is skipped and never restored or overwritten. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Files one capture records at most; more is `too_large`. */
export const MAX_FILES = 30_000;
/** New object bytes one capture writes at most; more is `too_large`. */
export const MAX_NEW_BYTES = 500 * 1024 * 1024;
/** How long one capture may take before the prompt goes on without it. */
export const CAPTURE_MS = 10_000;
/** The size of an ignore file read from the folder for the very first state of a root. */
export const MAX_RULES_BYTES = 1024 * 1024;

/**
 * Whether a relative `/`-separated path holds a credential name on the shared list (`device-core/src/secret_names.rs`, through the addon):
 * one list for every reader of a person's folder. Such a path is never recorded and, on a restore, never written.
 */
export type SecretTest = (relativePath: string) => boolean;

/** A name no list of paths here can carry, or the writer refuses to write (`check_relative` in the core: `:`, a backslash and NUL), or git reads as a pathspec. Never recorded. */
export const awkwardName = (name: string): boolean => ["\n", "\r", "\0", ":", "\\"].some((character) => name.includes(character));

/** The longest relative path, in UTF-8 bytes, the core's writer and the signed restore list accept (`MAX_PATH_BYTES` in `device-core/src/folder_view.rs`, which `exclude.test.ts` reads). A longer one is never recorded, so it is never a row of a plan. */
export const MAX_PATH_BYTES = 1024;

/** The `.git` entry of a folder (a directory, or the file a worktree has) is a boundary: never recorded, never entered. */
export const GIT_ENTRY = ".git";

/**
 * The per-thread permission mode of a cloud thread: how much of the run the owner leaves unasked.
 *
 * - `supervised` — every tool that is not read-only asks.
 * - `auto`       — today's behaviour: each tool keeps its own default. This is also what an absent value means.
 * - `full`       — every tool that would ask runs, except the ones that wait for a person and MCP or connector tools that
 *                  send or pay (`send-pay-tools.ts`).
 *
 * Pure data; the resolution is in `tool-permissions.ts`.
 */
export type ThreadPermissionMode = "auto" | "full" | "supervised";

export const THREAD_PERMISSION_MODES: ReadonlyArray<ThreadPermissionMode> = ["supervised", "auto", "full"];

/**
 * The error code of a refused mode save on a comparison column (`setThreadPermissionMode`). The column's mode is the comparison's, so the
 * save changed nothing: the client tells it apart from a save that failed by this code, not by its message.
 */
export const COMPARISON_COLUMN_MODE_CODE = "COMPARISON_COLUMN_MODE";

/**
 * The error code of a save refused because it would raise a mode above the organization's ceiling (`maxThreadMode`). Nothing was saved,
 * so the client tells it from a save that failed by this code, as it does {@link COMPARISON_COLUMN_MODE_CODE}.
 */
export const MODE_ABOVE_CEILING_CODE = "MODE_ABOVE_ORGANIZATION_CEILING";

/** What an absent value means. */
export const DEFAULT_THREAD_PERMISSION_MODE: ThreadPermissionMode = "auto";

export const isThreadPermissionMode = (value: unknown): value is ThreadPermissionMode =>
    typeof value === "string" && (THREAD_PERMISSION_MODES as ReadonlyArray<string>).includes(value);

/**
 * Built-ins that answer from data the app already holds, with no outbound call: they spend nothing, start nothing and send nothing
 * the model chose to a third party. `supervised` leaves these at their own mode. An allowlist: a built-in not named
 * here asks. `waitForPerson` only marks the chat for its own owner. A search, a lookup, or a memory query that reaches a provider (even one of the app's own, billed per request) asks.
 */
<<<<<<< HEAD
export const BUILTIN_TOOLS_READ_ONLY: ReadonlySet<string> = new Set(["dateTime", "instruction_read", "listChats", "listLanguages", "procedure_read", "readDocument", "waitForPerson"]);
||||||| 397ecd500
export const BUILTIN_TOOLS_READ_ONLY: ReadonlySet<string> = new Set(["dateTime", "instruction_read", "listLanguages", "procedure_read", "readDocument", "waitForPerson"]);
=======
export const BUILTIN_TOOLS_READ_ONLY: ReadonlySet<string> = new Set([
    "dateTime",
    "instruction_read",
    "listLanguages",
    "procedure_read",
    "readDocument",
    "waitForPerson",
]);
>>>>>>> feat/host-file-save

/**
 * The mode a new chat is created with, from the owner's default (`userSettings.defaultPermissionMode`). `undefined` stores nothing,
 * so the chat runs under the defaults exactly as a chat without a stored mode does: that is what an absent setting and `auto` both
 * mean. `full` is not given to an admin acting as the owner, as a bot's `full` is not (`chat/functions.ts`).
 */
export const newChatPermissionMode = (defaultMode: ThreadPermissionMode | undefined, impersonated: boolean): ThreadPermissionMode | undefined => {
    if (defaultMode === undefined || defaultMode === DEFAULT_THREAD_PERMISSION_MODE) {
        return undefined;
    }

    if (defaultMode === "full" && impersonated) {
        return undefined;
    }

    return defaultMode;
};

/**
 * Whether a message's parts hold a `/clear` divider: nothing before it is in the chat's context any more. A scheduled task's run leaves the
 * same part with `reason: "task_run"`, which marks where that run began and cuts nothing.
 */
export const hasClearDivider = (parts: ReadonlyArray<unknown>): boolean =>
    parts.some((part) => {
        const { data, type } = (part ?? {}) as { data?: { reason?: unknown }; type?: unknown };

        return type === "data-contextReset" && data?.reason === "clear";
    });

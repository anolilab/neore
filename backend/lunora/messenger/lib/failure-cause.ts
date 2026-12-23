/** What a failed call is logged with: its name and code, never its message (which could quote what was read). */
export const failureCause = (error: unknown): { code?: string; name: string } => {
    const code = (error as { code?: unknown } | null)?.code;

    return { ...(typeof code === "string" && { code }), name: error instanceof Error ? error.name : typeof error };
};

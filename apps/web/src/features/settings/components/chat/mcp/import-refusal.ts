/** Why this computer would not answer, from what it threw. Only the words of `apps/desktop/src/device/mcp-import.ts` are known; none is shown as it came. */
export type Refusal = "busy" | "expired" | "failed" | "no_file" | "switched_off" | "too_many_files";

// Matched in a part of the message, because the shell's IPC layer wraps it ("Error invoking remote method ...: Error: ...").
const KNOWN: ReadonlyArray<readonly [string, Refusal]> = [
    ["switched off", "switched_off"],
    ["already open", "busy"],
    ["no file to read", "no_file"],
    ["ask for fewer tools", "too_many_files"],
    ["waited too long", "expired"],
];

export const refusalOf = (error: unknown): Refusal => {
    const message = error instanceof Error ? error.message : "";

    return KNOWN.find(([part]) => message.includes(part))?.[1] ?? "failed";
};

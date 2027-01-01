/**
 * The gate of Neore's own tools that change something (`acp/own-tools.ts`), for a coding agent on the person's computer. Every such tool passes it, whatever it changes.
 *
 * It starts from the mode a cloud chat's tool of the same kind has by the person's own settings and their organization's cap, and only ever lowers it. An agent on a
 * computer reads files anyone may have written, so the person's Auto counts only while the agent works on their own words (`connected-servers.ts#isInOwnWords`).
 */
import { inputConcealsText } from "../../chat/lib/input-hides-text";
import type { ToolPermissionMode } from "../../chat/lib/tool-permissions";
import { sha256Hex } from "../../lib/crypto";

/**
 * - `always`: the person is asked about every call, whatever they set, and only Off says otherwise.
 * - `unless_auto`: they are asked unless they set the tool to Auto themselves.
 */
export type ChangeAsks = "always" | "unless_auto";

/** The mode one call of such a tool runs under. `mode`: the cloud tool's (`resolveToolPermission`). */
export const changeMode = (
    mode: ToolPermissionMode,
    { asks, input, isOwnWords, name }: { asks: ChangeAsks; input: Record<string, unknown>; isOwnWords: boolean; name: string },
): ToolPermissionMode => {
    if (mode !== "auto") {
        return mode;
    }

    // Text that hides something from a reader is looked at by a person, as in a cloud chat (`applyToolPermissions`).
    return asks === "always" || !isOwnWords || inputConcealsText(input, name) ? "ask" : "auto";
};

/**
 * What the input may take of a question. The computer's window cuts one past 16 KiB (`MAX_DETAILS` in `device-core/src/acp_permission.rs`), its title and kind
 * included, and nobody can approve what they were not shown.
 */
const MAX_QUESTION_BYTES = 15 * 1024;

/** Whether the window shows the whole input, written there as `apps/desktop/src/acp/session.ts#askServerCall` does. */
export const fitsQuestion = (input: Record<string, unknown>): boolean =>
    new TextEncoder().encode(JSON.stringify({ command: JSON.stringify(input, undefined, 2) })).length <= MAX_QUESTION_BYTES;

/** What an approval is for: the tool as it was described, and every argument of the call. An approval of one reply never sends another. */
export const changeFingerprint = async (tool: { inputSchema: unknown; name: string }, input: Record<string, unknown>): Promise<string> =>
    await sha256Hex(JSON.stringify({ arguments: input, input: tool.inputSchema, name: tool.name }));

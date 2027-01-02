/** Every way a start or a message of an API key's is refused, as one closed list: the public API words each, and a new one does not compile until it does. */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import { HOST_START_CODES, HOST_START_OUT_OF_SCOPE, type HostStartRefusal } from "./start";
import { WORKTREE_UNAVAILABLE_CODE } from "./worktree";

/** Why a message was not taken. Returned and not thrown: what a refused send began (a session that loads again) stays, as for the person's own. */
export const vKeySendRefusal = v.object({
    refused: v.union(
        v.literal("agent_signed_out"),
        v.literal("busy"),
        v.literal("empty"),
        v.literal("id_reused"),
        v.literal("key_codex_refused"),
        v.literal("key_revoked"),
        v.literal("key_starts_off"),
        v.literal("key_turns_full"),
        v.literal("left_organization"),
        v.literal("model_unavailable"),
        v.literal("names_command"),
        v.literal("not_allowed"),
        v.literal("not_found"),
        v.literal("offline"),
        v.literal("outdated"),
        v.literal("project_untrusted"),
        v.literal("rate_limited"),
        v.literal("session_ended"),
        v.literal("session_starting"),
        v.literal("shared"),
        v.literal("too_large"),
        v.literal("turn_running"),
    ),
});

export type KeySendRefusal = Infer<typeof vKeySendRefusal>["refused"];

/** The refusals only a start by a key gets, beside those of any start (`HOST_START_CODES`): no client of the app sees one. */
const KEY_START_CODES = {
    id_reused: "HOST_START_ID_REUSED",
    key_codex_refused: "HOST_START_KEY_CODEX_REFUSED",
    key_revoked: "HOST_START_KEY_REVOKED",
    key_starts_off: "HOST_START_KEY_STARTS_OFF",
    key_turns_full: "HOST_START_KEY_TURNS_FULL",
    names_command: "HOST_START_NAMES_COMMAND",
} as const;

type KeyStartRefusal = keyof typeof KEY_START_CODES;

export const keyStartError = (refusal: KeyStartRefusal, message: string): LunoraError =>
    new LunoraError("BAD_REQUEST", message, { data: { code: KEY_START_CODES[refusal] } });

export type KeyChatRefusal = HostStartRefusal | KeySendRefusal | KeyStartRefusal | "out_of_scope" | "worktree_unavailable";

const REFUSAL_OF_CODE: ReadonlyMap<unknown, KeyChatRefusal> = new Map([
    ...Object.entries({ ...HOST_START_CODES, ...KEY_START_CODES }).map(([refusal, code]) => [code, refusal as KeyChatRefusal] as const),
    [HOST_START_OUT_OF_SCOPE, "out_of_scope"],
    [WORKTREE_UNAVAILABLE_CODE, "worktree_unavailable"],
]);

/** Which refusal of a start an error is, by its code; undefined for an error that is none. */
export const startRefusalOfError = (error: unknown): KeyChatRefusal | undefined =>
    REFUSAL_OF_CODE.get((error as { data?: { code?: unknown } } | null)?.data?.code);

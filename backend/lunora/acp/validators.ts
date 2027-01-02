import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import {
    SECRET_FIELDS_MAX,
    SECRET_FORMAT_PREFIX_MAX,
    SECRET_HEADER_NAME_MAX,
    SECRET_HEADER_VALUE_MAX,
    SECRET_LABEL_MAX,
    SECRET_PURPOSE_MAX,
    SECRET_SERVER_NAME_MAX,
} from "../chat/tools/request-secret-constants";
import { vCapabilityReport } from "../lib/capability-report";
import { HOST_TURN_MAX_MS, MAX_PATCH_CHARS, MAX_SUMMARY_FILES } from "./lib/constants";
import { isFolderRelativePath } from "./lib/changes";
import { fieldsAreWellFormed } from "./lib/question-answers";
import {
    QUESTION_DESCRIPTION_MAX,
    QUESTION_LABEL_MAX,
    QUESTION_MAX_CHOICES,
    QUESTION_MAX_FIELDS,
    QUESTION_MESSAGE_MAX,
    QUESTION_REFUSED_LABELS_MAX,
    QUESTION_REQUEST_ID_MAX,
    QUESTION_TEXT_ANSWER_MAX,
    QUESTION_WAIT_MS,
} from "./lib/question-limits";

/**
 * Host-run threads: validators shared by the schema, the ingest route and the readers
 * (acp-agent-host.md §4.2, §4.6, §5.1).
 */

/**
 * Where a host turn is, as the backend knows it: `accepted` (stored, call queued), `received` (the host
 * persisted the command), `running` (the agent sent its first turn event), `ended`. Only ever moves forward;
 * a local prompt skips the first stages.
 */
export const vHostState = v.union(v.literal("accepted"), v.literal("received"), v.literal("running"), v.literal("ended"));

/**
 * Why a host stream ended. The first four are the host's own `turn_end` reasons; the rest are the backend's:
 * the reaper (`timeout`), a revoked device (`revoked`) and the Stop button (`stopped`).
 */
export const vHostEndReason = v.union(
    v.literal("finished"),
    v.literal("cancelled"),
    v.literal("failed"),
    v.literal("interrupted"),
    v.literal("timeout"),
    v.literal("revoked"),
    v.literal("stopped"),
);

/** A host agent's usage-limit stop, as its `turn_end` says and the saved reply keeps. `resetAt` is epoch ms. */
export const vUsageLimit = v.object({
    resetAt: v.optional(v.number().check((at) => Number.isSafeInteger(at) && at > 0, { message: "A time in epoch milliseconds" })),
});

/** Why a chat did not continue by itself when its usage limit reset (`acp/usage-limit-continue.ts`). A fixed word each client words itself. */
export const vLimitContinueReason = v.union(
    v.literal("archived"),
    v.literal("locked"),
    v.literal("newer_message"),
    v.literal("not_allowed"),
    v.literal("offline"),
    v.literal("paused"),
    v.literal("session_ended"),
    v.literal("turn_running"),
    v.literal("unavailable"),
);

/**
 * The owner's wish that a chat stopped on its usage limit continues by itself at the reset, on the session that stopped
 * (`acpSessions.limitContinue`). For one stopped reply only. Without a `reason` it waits for its job; with one, it sent nothing.
 * Ids and times only: the prompt is read from its row when the job runs.
 */
export const vLimitContinue = v.object({
    // When the job runs.
    at: v.number(),
    jobId: v.optional(v.string().max(256)),
    // The organization that caps the chat, as the owner's request resolved it: the job has no caller to ask.
    organizationId: v.optional(v.string().max(128)),
    plan: v.union(v.literal("free"), v.literal("premium")),
    reason: v.optional(vLimitContinueReason),
    replyId: v.string().max(128),
    // What the job is matched on, so the job of an opt-in that was taken back does nothing.
    token: v.string().max(128),
    // How often the job put off a send that could not go yet. Unset before the first time.
    tries: v.optional(v.number()),
});

/**
 * An id the agent chose, as the computer checks it: at most 128 UTF-8 bytes. A character count would admit an id the computer
 * refuses, after the change is already sent.
 */
export const fitsIdBytes = (text: string): boolean => new TextEncoder().encode(text).length <= 128;

/**
 * The agent's context use and cost, as it reports them (`session_state`). Counts are whole and non-negative, the cost is a
 * finite non-negative amount, and the currency is cut to 8 characters on the desktop (`apps/desktop/src/acp/agent-state.ts`).
 */
export const vAgentUsage = v.object({
    cost: v.optional(
        v.object({
            amount: v.number().check((amount) => Number.isFinite(amount) && amount >= 0, { message: "Invalid cost" }),
            currency: v.string().min(1).max(8),
            /** The computer worked it out from the maker's list prices, for an agent that names no cost. */
            estimated: v.optional(v.literal(true)),
        }),
    ),
    /** Only in a report: the estimate sent before no longer holds and is taken back. Never stored. */
    noEstimate: v.optional(v.literal(true)),
    size: v.number().check((count) => Number.isSafeInteger(count) && count >= 0, { message: "Counts are non-negative integers" }),
    used: v.number().check((count) => Number.isSafeInteger(count) && count >= 0, { message: "Counts are non-negative integers" }),
});

/** A whitespace character: a command name holding one is not a single token in the draft. */
const WHITESPACE = /\s/u;

/** The slash commands an agent advertised. The desktop cuts its own lists to these bounds (`agent-state.ts`): keep them in step. */
// The characters the prompt cleaning removes (see `packages/ai` hidden text): a name holding one would be sent as another name.
const HIDDEN_NAME_CHARS = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u{2028}\u{2029}]/u;

export const vAgentCommands = v
    .array(
        v.object({
            description: v.string().max(300),
            hint: v.optional(v.string().max(200)),
            name: v
                .string()
                .min(1)
                .max(64)
                .check((name) => !WHITESPACE.test(name), { message: "A command name has no spaces" })
                .check((name) => !HIDDEN_NAME_CHARS.test(name), { message: "A command name has no hidden characters" }),
        }),
    )
    .max(100);

/** What an agent reported about itself outside its turns, as stored on the session row (`session_state`). */
export const vAcpAgentState = v.object({
    availableCommands: v.optional(vAgentCommands),
    // The options the agent offers (model, reasoning effort, mode, ...): at most 20, each with at most 100 choices. Each of
    // configOptions, modes and models is present on its own and replaced whole.
    configOptions: v.optional(
        v
            .array(
                v.object({
                    category: v.optional(v.string().max(64)),
                    choices: v
                        .array(v.object({ name: v.string().max(200), value: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }) }))
                        .check((value) => value.length <= 100, { message: "Too many choices" }),
                    currentValue: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
                    id: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
                    name: v.string().max(200),
                }),
            )
            .check((value) => value.length <= 20, { message: "Too many options" }),
    ),
    // The legacy model state. Shown, never changed: there is no stable call that sets it.
    models: v.optional(
        v.object({
            available: v
                .array(v.object({ id: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }), name: v.string().max(200) }))
                .check((value) => value.length <= 100, { message: "Too many models" }),
            current: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
        }),
    ),
    // The legacy mode state, for an agent that sends no `configOptions`.
    modes: v.optional(
        v.object({
            available: v
                .array(v.object({ id: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }), name: v.string().max(200) }))
                .check((value) => value.length <= 100, { message: "Too many modes" }),
            current: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
        }),
    ),
    usage: v.optional(vAgentUsage),
});

/** How the agent answered the last change of one of its options (`acp_set_config`), shown beside the options. */
export const vAcpOptionResult = v.object({
    at: v.number(),
    callId: v.string().max(128),
    optionId: v.optional(v.string().max(128)),
    outcome: v.union(v.literal("confirmed"), v.literal("refused")),
    reason: v.optional(v.string().max(300)),
    valueId: v.string().max(128),
});

/**
 * Where a host turn left the agent's plan and its latest terminal commands, stored on the session row so a switch can carry
 * it in its handoff (`acp/lib/work-checkpoint.ts`; a closed shape, rendered by `agent/work-state.ts`). Not a file checkpoint.
 */
export const vAcpWorkCheckpoint = v.object({
    capturedAt: v.number(),
    entries: v
        .array(v.object({ status: v.union(v.literal("done"), v.literal("in_progress"), v.literal("open")), title: v.string().max(200) }))
        .check((entries) => entries.length <= 20, { message: "Too many tasks" }),
    lastChecks: v.array(v.object({ exit: v.number(), label: v.string().max(200) })).check((checks) => checks.length <= 3, { message: "Too many checks" }),
    // Tasks left out of `entries`, so the handoff can still count them.
    omitted: v.optional(v.object({ done: v.number(), open: v.number() })),
    // The turn's own prompt row: the state belongs to the paths that hold it, whatever branch was shown when the turn ended.
    promptMessageId: v.string(),
    // `threads.summaryEpoch` then: an in-place edit moves it.
    summaryEpoch: v.number(),
});

/**
 * Why a session never opened, when the computer says so with a code instead of words: the agent is not signed in on that computer, it is not known to
 * be on the model the chat was started for (`model_*`: it does not offer it, did not take it, did not answer, did not confirm it, or lists no models), or the project brings agent settings that run programs and nobody has trusted it there.
 */
export const vStartFailure = v.union(
    v.literal("agent_signed_out"),
    v.literal("model_gone"),
    v.literal("model_refused"),
    v.literal("model_unanswered"),
    v.literal("model_unconfirmed"),
    v.literal("model_unlisted"),
    v.literal("project_untrusted"),
);

const startModelIds = {
    optionId: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
    valueId: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
};

/** A model as a client chooses it, by the agent's own ids of the option and its value. */
export const vStartModelChoice = v.object(startModelIds);

/** The longest name of a model a session keeps. */
export const START_MODEL_NAME_MAX = 200;

/** The model a session is started for (`lib/start-model.ts`), with the name its agent gave it. */
export const vStartModel = v.object({ ...startModelIds, name: v.string().max(START_MODEL_NAME_MAX) });

const vCount = v.number().check((count) => Number.isSafeInteger(count) && count >= 0, { message: "Counts are non-negative integers" });

/** What a run nobody was there for left, as the computer counted it in its own record. Never a name of a file: those stay there. */
export const vRunCounts = v.object({
    /** Files the person's rules let the agent change. */
    changed: vCount,
    /** How many more worktrees the folder takes. */
    placesLeft: v.optional(vCount),
    /** How many it has. */
    placesTaken: v.optional(vCount),
    /** Those of `changed` that something runs later without asking. */
    runLater: vCount,
});

export type RunCounts = Infer<typeof vRunCounts>;

/** What started a run nobody is there for (`RunSource` in `envelope.rs`, which knows more: an event and a pull request watch start none yet). */
export const vRunSource = v.union(v.literal("dependency"), v.literal("manual"), v.literal("schedule"), v.literal("webhook"));

export type RunSource = Infer<typeof vRunSource>;

/** What sent a prompt that nobody typed: its kind, its own id (an API key's row, the row of a task's run) and the name it goes by (`lib/origin.ts`). */
export const vPromptOrigin = v.object({
    id: v.string(),
    kind: v.union(v.literal("api_key"), v.literal("unattended")),
    name: v.string(),
    // Of a run nobody is there for, always: whose row `id` is (`lib/run-origin.ts`).
    source: v.optional(vRunSource),
});

/** Here and not in `lib/origin.ts`: the clients read messages through types that name it, and must not reach what runs in the backend alone. */
export type PromptOrigin = Infer<typeof vPromptOrigin>;

/**
 * Why such a prompt was refused, or its turn cut, in the words the computer signs or posts (`apps/desktop/src/acp/origin-prompts.ts`). Whether the agent
 * had it by then is said for each in one table (`lib/origin.ts#ORIGIN_REFUSALS`).
 */
export const vOriginRefusal = v.union(
    v.literal("agent_mode"),
    v.literal("agent_mode_left"),
    v.literal("agent_outdated"),
    v.literal("already_sent"),
    v.literal("key_codex_refused"),
    v.literal("key_revoked"),
    v.literal("key_starts_not_here"),
    v.literal("key_starts_off"),
    v.literal("key_turns_full"),
    v.literal("names_command"),
    v.literal("not_recorded"),
    v.literal("project_untrusted"),
    v.literal("unattended_called_off"),
    v.literal("unattended_day_full"),
    v.literal("unattended_late"),
    v.literal("unattended_not_here"),
    v.literal("unattended_off"),
    v.literal("unattended_others_full"),
    v.literal("unattended_outdated"),
    v.literal("unattended_turns_full"),
    v.literal("unattended_unanswered"),
    v.literal("web_search_on"),
);

/**
 * Why a session that had opened ended without a person's wish, so the chat can go on in a new one: the app on the computer stopped (a quit, a crash, an
 * update), or the agent did not answer a Stop within its grace period. A closed list the computer's close names; any other word is read as no reason.
 * A person's close, a removed computer, a deleted chat and a revoked approval carry none and stay ended.
 */
export const vCloseReason = v.union(v.literal("app_stopped"), v.literal("stop_unanswered"));

export type CloseReason = Infer<typeof vCloseReason>;

/** The same, and `given_up`: the person kept another chat of the same message (`keep-one.ts`), which ended this one's session. Only the backend writes it. */
export const vStoppedBy = v.union(v.literal("app_stopped"), v.literal("given_up"), v.literal("stop_unanswered"));

export type StoppedBy = Infer<typeof vStoppedBy>;

/** The reason a close post names, or `undefined` for a word that is not on the list or is not a string: a newer desktop's close is taken as a plain close, never refused. */
export const readStoppedBy = (value: unknown): CloseReason | undefined => {
    const known = vCloseReason.safeParse(value);

    return known.ok ? known.value : undefined;
};

/** Where a session's worktree stands. Unset on a session that never asked for one, and until the computer reports. */
export const vWorktreeState = v.union(v.literal("active"), v.literal("removed"), v.literal("kept"), v.literal("failed"));

/** Another chat that changed the same files as this one (`lib/file-overlap.ts`), as its owner is shown it. A locked chat is not named. */
export const vFileOverlapView = v.object({
    files: v.array(v.string().max(1024)),
    isLocked: v.optional(v.literal(true)),
    threadId: v.string(),
    title: v.optional(v.string()),
    until: v.number(),
});

/**
 * Why a move of a chat into its own worktree was refused or did not finish: one closed list of codes, never text. The web words each in the person's
 * language. `moving` is the refusal every other action of the chat answers while a move is under way.
 */
export const vMoveReason = v.union(
    v.literal("already_in_worktree"),
    v.literal("archived"),
    v.literal("busy"),
    v.literal("changed_since"),
    v.literal("failed"),
    v.literal("fork_running"),
    v.literal("interrupted"),
    v.literal("locked"),
    v.literal("moving"),
    v.literal("no_room"),
    v.literal("not_a_repository"),
    v.literal("not_enabled"),
    v.literal("not_found"),
    v.literal("offline"),
    v.literal("organization"),
    v.literal("other_chat_running"),
    v.literal("outdated"),
    v.literal("session_not_open"),
    v.literal("temporary"),
    v.literal("timed_out"),
    v.literal("too_many_changes"),
    v.literal("too_many_worktrees"),
    v.literal("turn_running"),
    v.literal("unsafe_state"),
    v.literal("unsupported"),
    v.literal("unsupported_platform"),
    v.literal("work_running"),
);

/**
 * Why the work of a chat was not carried to another computer, or its branch not deleted: one closed list of codes, never text. The ones a move has mean the
 * same here; `target_*` and `worktrees_off` are about the computer the chat was to go to, `replaced` a branch no start will fetch any more because the
 * chat went on elsewhere.
 */
export const vHandoffReason = v.union(
    v.literal("archived"),
    v.literal("branch_changed"),
    v.literal("branch_unknown"),
    v.literal("busy"),
    v.literal("changed_since"),
    v.literal("delete_failed"),
    v.literal("different_repository"),
    v.literal("failed"),
    v.literal("fork_running"),
    v.literal("interrupted"),
    v.literal("key_codex_refused"),
    v.literal("large_in_commits"),
    v.literal("locked"),
    v.literal("moving"),
    v.literal("no_remote"),
    v.literal("no_room"),
    v.literal("not_a_repository"),
    v.literal("not_found"),
    v.literal("not_on_remote_yet"),
    v.literal("nothing_to_carry"),
    v.literal("offline"),
    v.literal("organization"),
    v.literal("other_chat_running"),
    v.literal("outdated"),
    v.literal("push_failed"),
    v.literal("push_unknown"),
    v.literal("remote_moved"),
    v.literal("remote_unreachable"),
    v.literal("remote_unsupported"),
    v.literal("replaced"),
    v.literal("secret_in_commits"),
    v.literal("session_not_open"),
    v.literal("switched_off"),
    v.literal("target_model"),
    v.literal("target_offline"),
    v.literal("target_outdated"),
    v.literal("target_unavailable"),
    v.literal("temporary"),
    v.literal("timed_out"),
    v.literal("too_many_changes"),
    v.literal("turn_running"),
    v.literal("unsafe_state"),
    v.literal("unsupported"),
    v.literal("unsupported_platform"),
    v.literal("work_running"),
    v.literal("worktrees_off"),
);

/**
 * Where the branch that carries a chat's work stands: `planned` (the capture was asked for), `captured` (it is on the remote), `fetched` (the other computer's
 * agent opened in a worktree made from it), `failed` (with its reason; the branch may be on the remote all the same), `deleted`.
 */
export const vHandoffState = v.union(v.literal("captured"), v.literal("deleted"), v.literal("failed"), v.literal("fetched"), v.literal("planned"));

/**
 * A move of a chat, on its newest session row, written in the same transaction as the `acp_move` call. `copying`: the computer is making the worktree
 * (the apply is open); `ready`: it answered, and the job that switches the chat over is scheduled; `failed`: it ended without a switch, with its reason, and
 * only informs until the next plan, apply or turn. A `copying` or `ready` marker blocks the chat's other actions only until `until`: every reader applies it
 * (`lib/move-marker.ts`), so nothing keeps a chat blocked for good. No path, no file name and no token: the branch and the count of copied files only.
 */
export const vMoveMarker = v.object({
    at: v.number(),
    // The branch the computer made, and how many files it copied: set with `ready`.
    branch: v.optional(v.string().max(100)),
    callId: v.string().max(128),
    copied: v.optional(v.number()),
    // The organization that caps the chat, as the apply resolved it: the job has no caller to ask.
    organizationId: v.optional(v.string().max(128)),
    reason: v.optional(vMoveReason),
    requestId: v.string().max(128),
    state: v.union(v.literal("copying"), v.literal("failed"), v.literal("ready")),
    // The time past which a `copying` or `ready` marker no longer blocks anything.
    until: v.optional(v.number()),
    worktreeId: v.string().max(8),
});

/**
 * Why a chat that was given up keeps its folder, or was left as it is (`lib/retire.ts`): the computer's words first (`REASONS` in `acp_retire.rs`, pinned by a
 * test), then the backend's own. One closed list, which the web and the phone word in the person's language.
 */
export const RETIRE_REASONS = [
    "not_registered",
    "other_chat",
    "not_of_run",
    "kept_chat",
    "kept_gone",
    "not_enabled",
    "not_approved",
    "agent_running",
    "commit_failed",
    "commit_refused",
    "detached",
    "elsewhere",
    "failed",
    "git_refused",
    "half_removed",
    "hidden_files",
    "ignored_files",
    "in_progress",
    "in_use",
    "loose_commits",
    "not_there",
    "other_kept",
    "own_repository",
    "pairing_changed",
    "still_removing",
    "too_late",
    "unreadable",
    "unsaved",
    "busy",
    "changed",
    "interrupted",
    "locked",
    "offline",
    "out_of_scope",
    "outdated",
    "timed_out",
    "unpaired",
] as const;

/** The same list, written out: the types made from the schema read literals only. */
export const vRetireReason = v.union(
    v.literal("not_registered"),
    v.literal("other_chat"),
    v.literal("not_of_run"),
    v.literal("kept_chat"),
    v.literal("kept_gone"),
    v.literal("not_enabled"),
    v.literal("not_approved"),
    v.literal("agent_running"),
    v.literal("commit_failed"),
    v.literal("commit_refused"),
    v.literal("detached"),
    v.literal("elsewhere"),
    v.literal("failed"),
    v.literal("git_refused"),
    v.literal("half_removed"),
    v.literal("hidden_files"),
    v.literal("ignored_files"),
    v.literal("in_progress"),
    v.literal("in_use"),
    v.literal("loose_commits"),
    v.literal("not_there"),
    v.literal("other_kept"),
    v.literal("own_repository"),
    v.literal("pairing_changed"),
    v.literal("still_removing"),
    v.literal("too_late"),
    v.literal("unreadable"),
    v.literal("unsaved"),
    v.literal("busy"),
    v.literal("changed"),
    v.literal("interrupted"),
    v.literal("locked"),
    v.literal("offline"),
    v.literal("out_of_scope"),
    v.literal("outdated"),
    v.literal("timed_out"),
    v.literal("unpaired"),
);

const vRetireState = v.union(v.literal("archived"), v.literal("left"), v.literal("removed"), v.literal("running"), v.literal("stayed"));

/** What became of a chat when the person kept another one of its run: written with the call to its computer, and settled by its answer. */
export const vRetireMarker = v.object({
    at: v.number(),
    // Where its work is, with `commit`: only what its computer said, both or neither. With `loose_commits`, `commit` alone is the one that is on no branch.
    branch: v.optional(v.string().max(100)),
    callId: v.optional(v.string().max(128)),
    commit: v.optional(v.string().max(64)),
    keptThreadId: v.string().max(128),
    reason: v.optional(vRetireReason),
    // `archived`: it had no worktree. `left`: the person finishes in the computer's own window. `stayed`: it can be asked for again.
    state: vRetireState,
});

/** What of it the owner's clients are shown. */
export const vRetireView = v.object({ branch: v.optional(v.string()), commit: v.optional(v.string()), reason: v.optional(vRetireReason), state: vRetireState });

/** Where the owner's other computers reach a shared dev server directly: a private address of the computer, and the port it listens on for this share. */
export const vPreviewPlace = v.object({ address: v.string().max(45), port: v.number() });

/** A dev server shared with its owner's other devices (`lib/preview.ts`). */
export const vPreviewShare = v.object({
    openedAt: v.number(),
    // Absent until the computer has said it, and where its owner has switched direct connections off.
    places: v.optional(v.array(vPreviewPlace)),
    port: v.number(),
    // The computer's name for the share, and the relay's.
    previewId: v.string().max(64),
    seenAt: v.number(),
    share: v.string().max(26),
});

const CHECKPOINT_ID = /^ckpt_[0-9a-f]{40}$/u;

/**
 * The shape of a file checkpoint's id (`ckpt_` and 20 random bytes in hex, as the desktop mints it). A random handle: never a path, a tree id or content.
 * A function, so the validator's `.check` names it (codegen reads the check by reference).
 */
const isCheckpointId = (value: string): boolean => CHECKPOINT_ID.test(value);

/** What one recorded or unrecorded state of a checkpoint holds: a status, the fixed reason when it was not recorded, and how many files it holds. Never a path. */
export const vCheckpointStateRecord = v.object({
    fileCount: v.optional(v.number().check((count) => Number.isSafeInteger(count) && count >= 0, { message: "Counts are non-negative integers" })),
    reason: v.optional(
        v.union(
            v.literal("disabled"),
            v.literal("git_missing"),
            v.literal("too_large"),
            v.literal("too_slow"),
            v.literal("unreadable"),
            v.literal("unsupported_platform"),
            v.literal("worktree_unsupported"),
        ),
    ),
    status: v.union(v.literal("not_recorded"), v.literal("recorded")),
});

/**
 * How a restore ended: the fixed phrases the computer signs (`PHRASES` in `device-core/src/acp_checkpoint.rs`, which `acp/lib/restore-result.ts` pins),
 * plus two of the backend's own: `failed` (refused or ended with no phrase from the list) and `no_answer` (the computer never answered).
 */
export const vRestoreEndPhrase = v.union(
    v.literal("block_unavailable"),
    v.literal("checkpoint_gone"),
    v.literal("failed"),
    v.literal("folder_changed"),
    v.literal("git_missing"),
    v.literal("interrupted"),
    v.literal("no_answer"),
    v.literal("not_enabled"),
    v.literal("outside_folder"),
    v.literal("partly_restored"),
    v.literal("restored"),
    v.literal("session_running"),
    v.literal("too_many"),
);

/** What a finished restore left on its checkpoint: the phrase, the counts when the computer gave them, the time. Never a path. */
export const vLastRestore = v.object({
    at: v.number(),
    counts: v.optional(v.object({ restored: v.number(), skipped: v.number() })),
    phrase: vRestoreEndPhrase,
});

export const vAcpSessionStatus = v.union(v.literal("starting"), v.literal("idle"), v.literal("busy"), v.literal("offline"), v.literal("ended"));

/** Where a gateway token stands in the ledger: not yet stored at the gateway, given out, or refused (`schema.ts#acpGatewayTokens`). */
export const vGatewayTokenState = v.union(v.literal("pending"), v.literal("active"), v.literal("revoked"));

/** The agent's own helpers as a running turn's stream body lists them (`lib/activity.ts`). */
export const vHostActivityHelpers = v.object({
    rows: v.array(
        v.object({
            durationMs: v.optional(v.number()),
            id: v.string().max(128),
            // Absent where it is not known: one left running in the background, or heard again after its end.
            status: v.optional(v.union(v.literal("running"), v.literal("done"), v.literal("failed"), v.literal("stopped"))),
            title: v.optional(v.string().max(500)),
        }),
    ),
    running: v.number(),
    total: v.number(),
});

/** A turn's length as its computer may send it (`turn_end.durationMs`): whole milliseconds, up to the longest a turn may run. */
export const isTurnDuration = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= HOST_TURN_MAX_MS;

/**
 * One event of a host turn, as the desktop posts it. `text` and `reasoning` become the chunk's text; every
 * other kind is kept on its chunk as `event`, so each event takes exactly one `(turnId, seq)` slot.
 * Spelled out in one union (not from shared consts): codegen reads a column's type from the inline expression.
 */
export const vHostEvent = v.union(
    v.object({
        agentKey: v.string().max(128),
        agentLabel: v.string().max(200),
        // What the agent reported at the handshake, mapped by the desktop into the capability report.
        capabilities: v.optional(vCapabilityReport),
        folderId: v.string().max(128),
        folderLabel: v.string().max(200),
        // For a session started as a fork of another (`forkSessionId`): whether the agent forked it, and why not (`fork_failed`,
        // or `fork_unsupported` for an agent that does not fork sessions).
        fork: v.optional(v.object({ forked: v.boolean(), reason: v.optional(v.string().max(500)) })),
        kind: v.literal("session_open"),
        nativeSessionId: v.optional(v.string().max(256)),
        // For a session started with a saved session id (harness switch S4): whether the agent loaded it, and why not (`load_failed`, or
        // `load_unsupported` for an agent that does not load saved sessions; any other text is read as `load_failed`).
        reattach: v.optional(v.object({ loaded: v.boolean(), reason: v.optional(v.string().max(500)) })),
        // The agent works without the project's own settings: the chat was begun by something nobody typed (`apps/desktop/src/acp/without-project.ts`).
        withoutProject: v.optional(v.literal(true)),
        // For a session the backend started in a worktree (`acp_start` with `worktree`): the branch the computer made it on. Never a path.
        // A session opened in the shared folder itself leaves it out, which the backend records as a worktree that was not used.
        worktree: v.optional(v.object({ branch: v.string().min(1).max(100) })),
    }),
    // The computer could not make the worktree a start asked for, so no agent was started (`worktree_failed`, posted turn-less on its own). `reason` is
    // one of the fixed phrases of `acp/lib/worktree.ts`; any other text is kept as the generic one.
    v.object({
        kind: v.literal("worktree_failed"),
        reason: v.string().max(200),
    }),
    // The computer could not start the agent because it is signed out (`start_failed`, posted turn-less on its own, like `worktree_failed`). The
    // code is one of a fixed list, never the agent's own words.
    v.object({
        code: vStartFailure,
        kind: v.literal("start_failed"),
    }),
    // An import (S6) of an agent's saved session: `import_open` finds or makes the thread, each `import_turn` is one
    // prompt and its reply, `import_end` closes the transcript. Posted as session-level (`import_open`) or turn-level posts.
    v.object({
        agentKey: v.string().max(128),
        agentLabel: v.string().max(200),
        capabilities: v.optional(vCapabilityReport),
        folderId: v.string().max(128),
        folderLabel: v.string().max(200),
        kind: v.literal("import_open"),
        nativeSessionId: v.string().max(256),
        title: v.optional(v.string().max(200)),
    }),
    v.object({
        kind: v.literal("import_turn"),
        reasoning: v.optional(v.string().max(65_536)),
        text: v.string().max(65_536),
        user: v.string().max(100_000),
    }),
    v.object({ kind: v.literal("import_end") }),
    // The agent's own state (the desktop's turn-less `session_state` post). Each field present replaces the stored one; `at` orders
    // the reports, so an older one arriving late is dropped (`applySessionState`).
    v.object({
        at: v.number().check((at) => Number.isSafeInteger(at) && at >= 0, { message: "Invalid time" }),
        availableCommands: v.optional(vAgentCommands),
        configOptions: v.optional(
            v
                .array(
                    v.object({
                        category: v.optional(v.string().min(1).max(64)),
                        choices: v
                            .array(
                                v.object({ name: v.string().max(200), value: v.string().min(1).check(fitsIdBytes, { message: "An id is at most 128 bytes" }) }),
                            )
                            .check((value) => value.length <= 100, { message: "Too many choices" }),
                        currentValue: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
                        id: v.string().min(1).check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
                        name: v.string().max(200),
                    }),
                )
                .check((value) => value.length <= 20, { message: "Too many options" }),
        ),
        kind: v.literal("session_state"),
        models: v.optional(
            v.object({
                available: v
                    .array(v.object({ id: v.string().min(1).check(fitsIdBytes, { message: "An id is at most 128 bytes" }), name: v.string().max(200) }))
                    .check((value) => value.length <= 100, { message: "Too many models" }),
                current: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
            }),
        ),
        modes: v.optional(
            v.object({
                available: v
                    .array(v.object({ id: v.string().min(1).check(fitsIdBytes, { message: "An id is at most 128 bytes" }), name: v.string().max(200) }))
                    .check((value) => value.length <= 100, { message: "Too many modes" }),
                current: v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
            }),
        ),
        // The desktop's count of its reports for this session, in the order it observed them. The newest one wins whatever the two
        // clocks say (`applySessionState`); a desktop that sends none is ordered by `at`.
        seq: v.optional(v.number().check((seq) => Number.isSafeInteger(seq) && seq >= 1, { message: "Invalid sequence number" })),
        usage: v.optional(vAgentUsage),
    }),
    // One state of a turn's file checkpoint (`acp/lib/checkpoint-rows.ts`): `before` is posted once the prompt is accepted and `after` BEFORE the
    // turn's `turn_end` (a stream that has ended takes nothing more). Only an id, a status, the fixed reason it was not recorded and a file count: never a
    // path, a tree id or content. It is not agent output (`isAgentEvent`), so it never moves a turn to `running`.
    v.object({
        fileCount: v.optional(v.number().check((count) => Number.isSafeInteger(count) && count >= 0, { message: "Counts are non-negative integers" })),
        id: v.string().check(isCheckpointId, { message: "A checkpoint id is ckpt_ and 40 hex digits" }),
        kind: v.literal("checkpoint"),
        // A bounded string, not a union: a reason this backend does not know yet must not fail the whole turn post (`recordCheckpointEvent` keeps only the
        // fixed ones and reads any other as `unreadable`).
        reason: v.optional(v.string().max(64)),
        state: v.union(v.literal("after"), v.literal("before")),
        status: v.union(v.literal("not_recorded"), v.literal("recorded")),
    }),
    // The turn runs on a model server of the person's own that the agent is linked to on that computer, and whether it waits for it. Only this:
    // which server it is stays there. Not agent output (`isAgentEvent`).
    v.object({ kind: v.literal("linked_server"), waiting: v.boolean() }),
    // Words the person added to the running turn, applied by the agent at its next safe point (protocol 16: only when the signed `acp_send` carried `report`). Takes a
    // slot of the turn, so the words stand where the agent took them; `callId` is the signed call that carried them, which the outcome is recorded on. Not agent output.
    v.object({ callId: v.string().max(128), kind: v.literal("steer"), text: v.string().max(100_000) }),
    // What became of words added to a turn when they did not go in (they start as the next message, or were dropped): posted turn-less, once, by the signed call's id.
    v.object({ callId: v.string().max(128), kind: v.literal("steer_outcome"), outcome: v.union(v.literal("handed_back"), v.literal("dropped")) }),
    v.object({ kind: v.literal("turn_start"), text: v.string().max(100_000) }),
    v.object({ kind: v.literal("text"), text: v.string().max(65_536) }),
    v.object({ kind: v.literal("reasoning"), text: v.string().max(65_536) }),
    v.object({
        id: v.string().max(128),
        kind: v.literal("tool"),
        status: v.union(
            v.literal("pending"),
            v.literal("in_progress"),
            v.literal("completed"),
            v.literal("failed"),
            v.literal("cancelled"),
            v.literal("declined"),
        ),
        title: v.string().max(500),
        toolKind: v.string().max(64),
    }),
    // The agent's plan for the turn, whole: each `plan` replaces the one before it. Shown live while the turn runs and never
    // kept on the saved reply, like the tool rows.
    v.object({
        entries: v
            .array(
                v.object({
                    content: v.string().max(500),
                    priority: v.union(v.literal("high"), v.literal("medium"), v.literal("low")),
                    status: v.union(v.literal("pending"), v.literal("in_progress"), v.literal("completed")),
                }),
            )
            .check((entries) => entries.length <= 50, { message: "Too many plan entries" }),
        kind: v.literal("plan"),
    }),
    // What a tool call printed (its text output, or its terminal's): the tail, masked on the desktop, and, once a terminal the
    // call ran in has exited, its exit code or the signal that ended it. An event of its own, posted only when it changed, so
    // the `tool` event keeps the shape its stored chunks were written in.
    v.object({
        exit: v.optional(
            v.object({
                code: v.optional(v.number().check((code) => Number.isSafeInteger(code), { message: "Invalid exit code" })),
                signal: v.optional(v.string().max(32)),
            }),
        ),
        // Beside `exit`: the terminal ran what the call's title says. Absent or false, the exit says nothing of the title.
        exitOfTitle: v.optional(v.boolean()),
        id: v.string().max(128),
        kind: v.literal("tool_output"),
        output: v.string().max(2000),
    }),
    // `command` and `target` may carry paths and file contents' names: §4.4 shows the request in full to its owner.
    v.object({
        command: v.optional(v.string().max(10_000)),
        // False when the command, target or details were cut: the web then offers a decline only.
        complete: v.optional(v.boolean()),
        folder: v.optional(v.string().max(500)),
        kind: v.literal("permission_request"),
        options: v
            .array(v.object({ kind: v.string().max(64), name: v.string().max(200), optionId: v.string().max(128) }))
            .check((options) => options.length <= 16, { message: "Too many options" }),
        // The plan the agent proposes when it asks to leave its plan mode; absent from an older desktop.
        plan: v.optional(v.string().max(40_000)),
        requestId: v.string().max(128),
        target: v.optional(v.string().max(2000)),
        tool: v.string().max(500),
        // The kind the agent gave the tool call (`execute`, `edit` ...); absent from an older desktop.
        toolKind: v.optional(v.string().max(64)),
    }),
    v.object({
        // A rule of the person's on the computer answered: nobody was asked, and no request came before it. What it was about stays there.
        byRule: v.optional(v.literal(true)),
        kind: v.literal("permission_resolved"),
        outcome: v.union(v.literal("allowed"), v.literal("declined"), v.literal("cancelled")),
        requestId: v.string().max(128),
    }),
    // A form question the agent asks the person (acp/lib/question-answers.ts). The desktop makes the fields from the agent's schema with ids of its own
    // (`f0`, `f1` ...). A request waits in the stream's pause list like a permission; `question_resolved` closes it. A refused form opens no pause.
    v.object({
        fields: v
            .array(
                v.object({
                    choices: v.optional(v.array(v.string().min(1).max(QUESTION_LABEL_MAX))),
                    default: v.optional(
                        v.union(
                            v.string().max(QUESTION_TEXT_ANSWER_MAX),
                            v.number().check(Number.isFinite, { message: "A finite number" }),
                            v.boolean(),
                            v
                                .array(v.number().check(Number.isSafeInteger, { message: "A whole number" }))
                                .check((picks) => picks.length <= QUESTION_MAX_CHOICES, {
                                    message: "Too many picks",
                                }),
                        ),
                    ),
                    description: v.optional(v.string().max(QUESTION_DESCRIPTION_MAX)),
                    format: v.optional(v.union(v.literal("email"), v.literal("uri"), v.literal("date"), v.literal("date-time"))),
                    id: v.string().max(3),
                    kind: v.union(
                        v.literal("text"),
                        v.literal("number"),
                        v.literal("integer"),
                        v.literal("boolean"),
                        v.literal("choice"),
                        v.literal("multi_choice"),
                    ),
                    label: v.string().min(1).max(QUESTION_LABEL_MAX),
                    max: v.optional(v.number().check(Number.isFinite, { message: "A finite number" })),
                    min: v.optional(v.number().check(Number.isFinite, { message: "A finite number" })),
                    required: v.boolean(),
                }),
            )
            .check((fields) => fieldsAreWellFormed(fields), { message: "A form of 1 to 10 well-formed fields" }),
        kind: v.literal("question_request"),
        message: v.string().max(QUESTION_MESSAGE_MAX),
        requestId: v.string().min(1).max(QUESTION_REQUEST_ID_MAX),
        // How long the question still waits, as the computer had it when it posted: a post held up by an outage says less than `QUESTION_WAIT_MS`.
        waitLeftMs: v.optional(v.number().check((left) => Number.isSafeInteger(left) && left >= 0 && left <= QUESTION_WAIT_MS, { message: "Invalid wait" })),
    }),
    v.object({
        // Only for `answered`: what the computer took, as the ids and values it was given.
        answers: v.optional(
            v
                .array(
                    v.object({
                        id: v.string().max(3),
                        value: v.union(
                            v.string().max(QUESTION_TEXT_ANSWER_MAX),
                            v.number().check(Number.isFinite, { message: "A finite number" }),
                            v.boolean(),
                            v
                                .array(v.number().check(Number.isSafeInteger, { message: "A whole number" }))
                                .check((picks) => picks.length <= QUESTION_MAX_CHOICES, {
                                    message: "Too many picks",
                                }),
                        ),
                    }),
                )
                .check((answers) => answers.length <= QUESTION_MAX_FIELDS, { message: "Too many answers" }),
        ),
        kind: v.literal("question_resolved"),
        outcome: v.union(v.literal("answered"), v.literal("declined"), v.literal("cancelled"), v.literal("expired")),
        requestId: v.string().min(1).max(QUESTION_REQUEST_ID_MAX),
    }),
    // The computer answered a form itself, for the person: it asked for a secret (`secret`) or the form is one it cannot show (`unsupported`). `labels` are
    // the fields that asked for the secret. Opens no pause.
    v.object({
        kind: v.literal("question_refused"),
        labels: v.optional(
            v.array(v.string().min(1).max(QUESTION_LABEL_MAX)).check((labels) => labels.length <= QUESTION_REFUSED_LABELS_MAX, { message: "Too many labels" }),
        ),
        message: v.string().max(QUESTION_MESSAGE_MAX),
        reason: v.union(v.literal("secret"), v.literal("unsupported")),
    }),
    // One of the agent's own children (acp-agent-host.md §4.7). `spawnId` is the tool call that started the child
    // and keys its transcript; the host posts these only when the agent reports its children.
    v.object({
        field: v.union(v.literal("text"), v.literal("reasoning")),
        kind: v.literal("child_text"),
        spawnId: v.string().max(128),
        text: v.string().max(65_536),
    }),
    v.object({
        id: v.string().max(128),
        kind: v.literal("child_tool"),
        spawnId: v.string().max(128),
        status: v.union(
            v.literal("pending"),
            v.literal("in_progress"),
            v.literal("completed"),
            v.literal("failed"),
            v.literal("cancelled"),
            v.literal("declined"),
        ),
        title: v.string().max(500),
        toolKind: v.string().max(64),
    }),
    v.object({
        // How long the helper ran, as its computer timed it. The route drops one that is no such length (`http.ts`), and an older desktop app sends none.
        durationMs: v.optional(v.number().check(isTurnDuration, { message: "Invalid helper length" })),
        kind: v.literal("child_end"),
        spawnId: v.string().max(128),
        status: v.union(v.literal("completed"), v.literal("failed"), v.literal("cancelled")),
        // Set only for a child that streamed no text: its completion message, whole.
        text: v.optional(v.string().max(65_536)),
    }),
    // A file the reply refers to, in the folder the agent was approved for. The desktop reads it (Rust, confined to
    // the folder), uploads it over the device upload route and names it here by `uploadId`; with no `uploadId` it was
    // over the size cap and only its name and size are kept. `fileId` and `storageKey` are the BACKEND's: the ingest
    // finalizes the upload and sets them, and drops any a device sent, so a device cannot name stored bytes.
    v.object({
        contentType: v.optional(v.string().max(100)),
        fileId: v.optional(v.string().max(64)),
        kind: v.literal("media"),
        name: v.string().max(255),
        reference: v.string().max(1024),
        size: v.number().check((size) => Number.isSafeInteger(size) && size >= 0, { message: "Invalid size" }),
        storageKey: v.optional(v.string().max(512)),
        uploadId: v.optional(v.string().max(64)),
    }),
    v.object({
        // Beside the stop `agent_mode`: the name of the mode the person is to choose, from the computer's own table (`apps/desktop/src/acp/asking-mode.ts`).
        askingMode: v.optional(v.string().max(40)),
        // Events of the turn were dropped while the backend was out of reach.
        dropped: v.optional(v.boolean()),
        // How long the agent had the turn, as its computer timed it; waiting for the person included. The route drops one that is no such length
        // (`http.ts`), and an older desktop app sends none.
        durationMs: v.optional(v.number().check(isTurnDuration, { message: "Invalid turn length" })),
        error: v.optional(v.string().max(1000)),
        // Whether all the agent's own helpers sent is in the turn's events, as its computer knows it: helper counts are kept only for `whole`.
        helperEvents: v.optional(v.union(v.literal("lost"), v.literal("whole"))),
        kind: v.literal("turn_end"),
        reason: v.union(v.literal("finished"), v.literal("cancelled"), v.literal("failed"), v.literal("interrupted")),
        // Of a run nobody was there for: what the computer counted in its own record. Numbers only: the names of the files stay there.
        run: v.optional(vRunCounts),
        // Why the agent stopped without a whole answer (`lib/host-stop.ts#reportedStopOf`). Any string: a word this backend does not know is dropped there.
        stop: v.optional(v.string().max(64)),
        // What the turn's own tool calls wrote (acp-agent-host.md §4.9). Paths are relative to the approved folder.
        summary: v.optional(
            v.object({
                files: v
                    .array(
                        v.object({
                            added: v.number().check((count) => Number.isSafeInteger(count) && count >= 0, { message: "Counts are non-negative integers" }),
                            path: v.string().min(1).max(1024).check(isFolderRelativePath, { message: "A path inside the folder, relative to it" }),
                            // The file's hunks in `patch` are the computer's recorded states' (`apps/desktop/src/acp/changes.ts`).
                            recorded: v.optional(v.literal(true)),
                            removed: v.number().check((count) => Number.isSafeInteger(count) && count >= 0, { message: "Counts are non-negative integers" }),
                        }),
                    )
                    .check((files) => files.length <= MAX_SUMMARY_FILES, { message: "Too many files" }),
                // The unified diff, or `{ tooLarge: true }` when the host could not keep it.
                patch: v.optional(v.union(v.string().max(MAX_PATCH_CHARS), v.object({ tooLarge: v.literal(true) }))),
            }),
        ),
        // Beside `failed`: the agent's account is out of quota, with the reset time if the agent gave one.
        usageLimit: v.optional(vUsageLimit),
    }),
);

/**
 * A permission request a host turn is waiting on, as the web and the phone show it: what the agent asked to do and
 * the options it offered. Only allow-once and reject-once options are ever listed (`acp/remote.ts`).
 */
export const vPendingPermission = v.object({
    command: v.optional(v.string().max(10_000)),
    folder: v.optional(v.string().max(500)),
    /** Something the agent wrote in the request holds a hidden character that nothing explains: the card warns. A client judges for itself where a server does not say. */
    hidesText: v.optional(v.boolean()),
    /** True when the request was cut, so the person is not offered "allow" for what they cannot read whole. */
    incomplete: v.optional(v.boolean()),
    options: v.array(v.object({ kind: v.string().max(64), name: v.string().max(200), optionId: v.string().max(128) })),
    /** The plan the agent proposes, as Markdown, for a request to leave its plan mode. */
    plan: v.optional(v.string().max(40_000)),
    /** True when the request asks to leave the agent's plan mode and no plan came with it: no "allow" is offered for a plan nobody can read here. */
    planMissing: v.optional(v.boolean()),
    requestId: v.string().max(128),
    /** True when the session was restored or forked from an agent session the computer knows nothing about: no "allow" is offered here, the computer allows it in its own window. */
    restored: v.optional(v.boolean()),
    /** True when Neore resumed the chat's own session: an "allow" is offered here, by a client that says Neore does not know everything it read before. */
    resumed: v.optional(v.boolean()),
    /** True when the session was handed untrusted content: no "allow" is offered here, the computer allows it in its own window. */
    tainted: v.optional(v.boolean()),
    target: v.optional(v.string().max(2000)),
    tool: v.string().max(500),
    /** The kind the agent gave the tool call, when the computer sent it: an `execute` one is never allowed from the phone's alert. */
    toolKind: v.optional(v.string().max(64)),
});

/** One field of a form question as the card shows it (`lib/question-answers.ts`). */
export const vHostQuestionField = v.object({
    choices: v.optional(v.array(v.string().max(QUESTION_LABEL_MAX))),
    default: v.optional(v.union(v.string().max(QUESTION_TEXT_ANSWER_MAX), v.number(), v.boolean(), v.array(v.number()))),
    description: v.optional(v.string().max(QUESTION_DESCRIPTION_MAX)),
    format: v.optional(v.union(v.literal("email"), v.literal("uri"), v.literal("date"), v.literal("date-time"))),
    id: v.string().max(3),
    kind: v.union(v.literal("text"), v.literal("number"), v.literal("integer"), v.literal("boolean"), v.literal("choice"), v.literal("multi_choice")),
    label: v.string().max(QUESTION_LABEL_MAX),
    max: v.optional(v.number()),
    min: v.optional(v.number()),
    required: v.boolean(),
});

/** One answered field as a thread keeps it: the ask-user card's record, and a yes or no as a value the client words. */
export const vHostQuestionEntry = v.object({
    format: v.optional(v.union(v.literal("date"), v.literal("date-time"))),
    note: v.optional(v.string().max(QUESTION_TEXT_ANSWER_MAX)),
    question: v.string().max(QUESTION_LABEL_MAX),
    selected: v.array(v.string().max(QUESTION_LABEL_MAX)),
    value: v.optional(v.union(v.boolean(), v.number())),
});

/** A form question the live turn waits on: the card's whole input. Ended and refused ones are read from the saved reply (`vHostQuestion`). */
export const vLiveHostQuestion = v.object({
    // When the computer stops waiting, on the server's clock, and that clock when this was read: a client shows the time left on its own.
    expiresAt: v.number(),
    fields: v.array(vHostQuestionField),
    message: v.string().max(QUESTION_MESSAGE_MAX),
    now: v.number(),
    requestId: v.string().max(QUESTION_REQUEST_ID_MAX),
});

export const vHostQuestionState = v.union(
    v.literal("answered"),
    v.literal("declined"),
    v.literal("cancelled"),
    v.literal("expired"),
    v.literal("refused"),
    v.literal("unrecorded"),
);

/**
 * A form question of a saved reply (`providerMetadata.neore.hostQuestions`). A refused one's `requestId`
 * is only a key (`refused:<slot>`); `answers` only for `answered`, and absent there too when they were too long to keep. `unrecorded`: the turn was
 * cut off before the computer said how the question ended.
 */
export const vHostQuestion = v.object({
    answers: v.optional(v.array(vHostQuestionEntry)),
    labels: v.optional(v.array(v.string().max(QUESTION_LABEL_MAX))),
    message: v.string().max(QUESTION_MESSAGE_MAX),
    reason: v.optional(v.union(v.literal("secret"), v.literal("unsupported"))),
    requestId: v.string().max(QUESTION_REQUEST_ID_MAX + 16),
    state: vHostQuestionState,
});

const vSecretUse = v.union(
    v.object({ header: v.string().max(SECRET_HEADER_NAME_MAX), kind: v.literal("mcp_header"), server: v.string().max(SECRET_SERVER_NAME_MAX) }),
    v.object({ kind: v.literal("provider_key"), provider: v.string().max(SECRET_LABEL_MAX) }),
);

const vSecretFormat = v.object({
    minLength: v.optional(v.number().max(SECRET_HEADER_VALUE_MAX)),
    prefix: v.optional(v.string().max(SECRET_FORMAT_PREFIX_MAX)),
});

/** What a coding agent asks the person for (`acp/secret-requests.ts`), as the cloud's tool takes it: what it is, why, and where each value goes. Never a value. */
export const vSecretAsked = v.object({
    fields: v.optional(
        v
            .array(
                v.object({
                    format: v.optional(vSecretFormat),
                    label: v.string().max(SECRET_LABEL_MAX),
                    name: v.string().max(SECRET_LABEL_MAX),
                    use: vSecretUse,
                }),
            )
            .max(SECRET_FIELDS_MAX),
    ),
    format: v.optional(vSecretFormat),
    label: v.string().max(SECRET_LABEL_MAX),
    purpose: v.optional(v.string().max(SECRET_PURPOSE_MAX)),
    use: v.optional(vSecretUse),
});

export const vHostSecretRequest = v.object({ asked: vSecretAsked, askedAt: v.number(), id: v.string().max(256) });

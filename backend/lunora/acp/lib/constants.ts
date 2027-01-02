/**
 * Host-run turns (`acp-agent-host.md`). The desktop (`apps/desktop/src/acp/ingest.ts`) keeps its own
 * copies of the sizes and the post interval; the backend re-applies them and never trusts the host's count.
 */

/** One signed post, body and all. The route refuses more before parsing it. */
export const MAX_INGEST_BYTES = 256 * 1024;

/** The longest prompt of a send, in characters. The signed call carries it whole and caps its input at 32 KiB, which refuses many a shorter one. */
export const MAX_SEND_CHARS = 30_000;

/** Events in one post: the host batches a quarter second of output, so this is far above any real batch. */
export const MAX_EVENTS_PER_POST = 500;

/** The reply written when a turn ends. The host caps its own transcript at the same length. */
export const MAX_HOST_REPLY_CHARS = 256_000;

/**
 * The reaper window: a host stream with no post for this long is set to `timeout` and its host is sent
 * `acp_cancel`. The host posts a keepalive every 30 s while a turn runs (`KEEPALIVE_MS` in `apps/desktop/src/acp/turn-channel.ts`), so a long silent
 * tool call keeps its stream.
 */
export const HOST_STREAM_IDLE_MS = 3 * 60_000;

/** How long the computer waits for the person's answer to a request (`WAIT` in `device-core/src/acp_permission.rs`): then it stops a run nobody is there for. */
export const HOST_ANSWER_WAIT_MS = 30 * 60_000;

/** The same in minutes, for whoever is told of it. */
export const ANSWER_MINUTES = HOST_ANSWER_WAIT_MS / 60_000;

/**
 * A stream waiting on a permission answer is not silent, so the reaper skips it (`acp/lib/reap.ts`). A turn
 * older than this is timed out whatever it is waiting on, so a host that never returns cannot hold one forever.
 */
export const HOST_TURN_MAX_MS = 6 * 60 * 60_000;

/** How long the agent of a running turn may give no sign of life before its chat says so (`lib/silence.ts`). Nothing ends the turn for it. */
export const HOST_SILENT_AFTER_MS = 10 * 60_000;

/** Unauthenticated posts one address may make a minute, before any database is touched. */
export const INGEST_FLOOD_LIMIT_PER_MINUTE = 1200;

/** `lastEventAt` on a session moves at most this often, so a live session list is not re-run per post. */
export const SESSION_TOUCH_MS = 30_000;

/**
 * A computer that reaches the server is never quiet this long while a turn runs: it posts every 30 s (`KEEPALIVE_MS`), a try can back off 30 s, and
 * `lastEventAt` moves at most every {@link SESSION_TOUCH_MS}. An end that arrives after a longer quiet may have waited on the computer.
 */
export const HOST_END_LATE_MS = 2 * 60_000;

/**
 * How long a chat has been in the trash before its computer is told to end the agent (`lib/session-over.ts`): the time an Undo has to find the
 * agent as it was.
 */
export const DELETED_AGENT_GRACE_MS = 60_000;

/**
 * A session the backend started (`acp_start`) is `starting` until the computer's agent opens it. The computer
 * accepts the command when it has it, well before the agent has started; an agent that then fails to start has no
 * other way to say so, so a session still `starting` this long after its command was accepted ends.
 */
export const START_GRACE_MS = 2 * 60_000;

/**
 * The same for a start that first fetches the work of another computer: the computer gives that up to three minutes (`FETCH_TIMEOUT_MS` in
 * `apps/desktop/src/acp/handoff/receive.ts`, which a test here reads), and then makes the worktree and starts the agent like any other.
 */
export const HANDOFF_START_GRACE_MS = 4 * 60_000 + START_GRACE_MS;

/**
 * The longest a start in a worktree may spend on the repository's setup script before its agent starts: the computer's own limit
 * (`SETUP_TIMEOUT_MS` in `apps/desktop/src/acp/setup/run.ts`, which a test here reads). Such a start gets this much longer to open.
 */
export const WORKTREE_SETUP_MS = 5 * 60_000;

/**
 * The longest a session may stay `starting` while its computer keeps saying that the agent is loading its saved session
 * (`lib/session-over.ts`): the longest start before the load, and the longest load the computer allows (`LOAD_MAX_MS` in
 * `apps/desktop/src/acp/load-watch.ts`, which a test here reads).
 */
export const SESSION_LOAD_MAX_MS = 15 * 60_000;
export const SESSION_OPEN_MAX_MS = HANDOFF_START_GRACE_MS + WORKTREE_SETUP_MS + SESSION_LOAD_MAX_MS;

/** Written on every terminal path of a coding-agent call, beside its status: the prompt does not outlive the call. */
export const ACP_CLEARED = { envelope: "", input: "" } as const;

/**
 * How long a dry run's list of relative paths may sit in its call's output after the computer answered: it is cleared when the person's client has
 * shown it and acknowledged it (`acknowledgeRestorePlan`), and at the latest this long after the answer (`clearRestorePlan`). A guess, not a measurement.
 */
export const RESTORE_PLAN_KEEP_MS = 10 * 60_000;

/** The checkpoints a thread keeps: the newest this many, as the computer keeps its own (a row past it is dropped when a newer one is written). */
export const CHECKPOINTS_PER_THREAD = 100;

/**
 * How long a checkpoint row is kept and offered for a restore: the computer's own 30 days, whose copies it prunes at the same age. A shard past the
 * housekeeping horizon gets no daily visit, so the rows are not left to it: writing one arms the shard for its expiry, and the shard tick removes the rows
 * past it and arms the shard again for the next one (`sweepCheckpoints`, `runShardTick`).
 */
export const CHECKPOINT_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** An imported transcript (S6) takes at most this many turns; the host keeps the first ones and says it cut the rest. */
export const MAX_IMPORT_TURNS = 1000;

/** Turns in one import post. Each is written as messages in the same mutation, so a post is kept small. */
export const MAX_IMPORT_TURNS_PER_POST = 25;

/** A turn's summary (acp-agent-host.md §4.9): files listed, and the patch as text. The host keeps its own smaller patch cap to fit a post. */
export const MAX_SUMMARY_FILES = 200;
export const MAX_PATCH_CHARS = 256 * 1024;

// ─── Files a host agent writes (acp-agent-host.md §4.8) ──────────────────────────────────────────────────
//
// PROVISIONAL, NOT MEASURED. The plan sets the cap and the types from a sample of real agent output before S8
// starts; none could be taken when this was written. They are chosen to sit inside what a chat attachment may be
// (`lib/document-limits.ts`: images 20 MB) and to cover what an agent plausibly leaves in a folder: a chart, a
// screenshot, a report. Change them here and in `packages/device-core/src/media.rs`, which holds the same numbers
// (`media-limits.test.ts` fails when the two disagree), once a sample exists.

/** An image up to this size is shown in the message; a larger one is offered as a file with its size. */
export const HOST_MEDIA_MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

/** A file above this is not uploaded: the reply names it and says how large it is. */
export const HOST_MEDIA_MAX_BYTES = 20 * 1024 * 1024;

/**
 * What the device upload route accepts. A strict subset of the chat allowlist: no SVG, HTML, script, stylesheet or
 * XML, which a browser would run. The desktop decides the same list from a file's bytes and name (`media.rs`).
 */
export const HOST_MEDIA_MIME_TYPES: ReadonlyArray<string> = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "application/pdf",
    "text/plain",
    "text/markdown",
    "application/json",
];

/** The types a message shows as an image. */
export const HOST_MEDIA_IMAGE_MIME_TYPES: ReadonlyArray<string> = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** The device upload route (`acp/upload-http.ts`). */
export const HOST_UPLOAD_PATH = "/hosts/uploads";

/** The largest `PATCH` body the device upload route buffers (the desktop sends 5 MiB chunks, TUS's usual size). */
export const HOST_UPLOAD_MAX_CHUNK_BYTES = 5 * 1024 * 1024;

/** Request headers of the device upload route: the signed payload (base64url JSON) and its signature (hex). */
export const HOST_UPLOAD_PAYLOAD_HEADER = "neore-device-request";
export const HOST_UPLOAD_SIGNATURE_HEADER = "neore-device-signature";

/** Media events one post may carry: a reply refers to a handful of files, and each is uploaded before the post. */
export const MAX_MEDIA_PER_TURN = 8;

/**
 * A fork's claim: the copy takes seconds, so a fork the action never finished (it was cut off between its two halves) frees its key soon,
 * not after a day. Past it `openHostFork` refuses, so a chat made by the first half and never given a session will not get one.
 */
export const FORK_CLAIM_TTL_MS = 10 * 60 * 1000;

/**
 * The `expiresAt` of the record that names a deferred fork's new chat (`host-fork-child`, one per attempt): it never lapses, so the claim
 * purge (`purgeExpiredClaims`, which takes only rows with `expiresAt` below now) never selects it and every read still sees it. The record is
 * the only pointer to a chat made by an attempt whose action stopped between the two halves, and the shard's housekeeping may not visit a
 * dormant shard for longer than any fixed window, so no time may decide when it goes, not even a long one. It is dropped when the fork opens
 * (`openHostFork`), when its chat is taken back and found gone, and when the cleanup finds the chat finished or deleted; a cleanup that
 * fails keeps it. With the account's erasure (the record is tagged with the owner) it is the only other way out.
 */
export const FORK_CHILD_RECORD_EXPIRES_AT = Number.MAX_SAFE_INTEGER;

/**
 * How long a "clear" answer to a prompt typed on the computer keeps its source chat from being forked (`acp/lib/fork-reservation.ts`). The
 * desktop releases it as soon as the prompt is in the agent, which takes well under a second, so this is only the bound on a computer that
 * died between the answer and the release. 30 s is the computer's own claim lease on an `acp_*` call (`ACP_CLAIM_LEASE_MS`): longer than any
 * live hand-off (the question's own deadline is a few seconds), short enough that a dead computer holds up a fork for no more than half a minute.
 */
export const FORK_RESERVATION_TTL_MS = 30_000;

/**
 * The longest block of account guidance an `acp_send` carries beside the person's prompt, in UTF-8 bytes. The computer refuses one over this
 * (`HOST_CONTEXT_MAX_BYTES` in `packages/device-core/src/acp_call.rs`), so the two must stay equal.
 */
export const HOST_CONTEXT_MAX_BYTES = 64 * 1024;

/**
 * What the composer may fill of {@link HOST_CONTEXT_MAX_BYTES}, counted in JSON-escaped UTF-8 bytes (a newline or a quote costs two). The
 * block rides inside the call's JSON input, which is capped as a whole (`MAX_ACP_SEND_INPUT_BYTES`), so it is the escaped size that has to
 * fit beside a prompt at the base cap. The budget does not depend on the prompt: the prompt and handoff keep their own base cap, and the
 * margin covers the `context` key, its quotes and the other keys.
 */
export const HOST_CONTEXT_BUDGET_BYTES = HOST_CONTEXT_MAX_BYTES - 1024;

/**
 * What the send may read of the caller's skill rows before it goes without guidance: 8 MiB, a quarter of the 32 MiB a transaction may read.
 * Each row is charged whole and holds up to 2 MB, so 50 enabled skills could not all be read; the rest of the transaction (the thread, the
 * session, the project and its rule row, the writes that queue the turn) needs the remainder.
 */
export const HOST_CONTEXT_SKILL_READ_BYTES = 8 * 1024 * 1024;

/**
 * After this long the composer reads the account's guidance again even when its stamp is unchanged: an agent that compacted its own history
 * has lost the block, and a skills-cache bump that failed (logged, not thrown) never changed the stamp. A digest that did not change sends nothing.
 */
export const HOST_CONTEXT_RECHECK_MS = 6 * 60 * 60 * 1000;

/** The most worktree ids one question or report of a computer names (`acp/worktree-state.ts`): the computer's own limit, `engine.rs`. */
export const WORKTREE_STATE_MAX_IDS = 50;

/** What a steer's call is refused with when the computer restarted before it could tell whether the agent took the words (`apps/desktop/src/acp/commands.ts`): the words may have been applied, so they are not given back. */
export const STEER_INTERRUPTED_REASON = "interrupted";

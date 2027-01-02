/**
 * Device execution limits. The device (`packages/device-core/src/`)
 * enforces its own copies of the size caps; the backend re-applies them and
 * never trusts the device's own count.
 */
import { HOST_CONTEXT_MAX_BYTES } from "../../acp/lib/constants";

/** A device is online while its last heartbeat is younger than this (the page beats every 30 s). */
export const DEVICE_ONLINE_WINDOW_MS = 75_000;

/** A call nobody claimed within this is "device offline". */
export const DEVICE_CLAIM_WINDOW_MS = 20_000;

/**
 * `acp_*` calls (a coding agent's start, send, cancel, permission answers, option changes and a repository clone) are not device tools: they have
 * their own claim window and their own open-call budget, so a stuck send never blocks the cancel.
 */
export const ACP_CLAIM_WINDOW_MS = 60_000;
export const MAX_OPEN_ACP_CALLS_PER_DEVICE = 3;
/** `acp_cancel` is counted apart: Stop must go out however many sends and answers are waiting. */
export const MAX_OPEN_ACP_CANCELS_PER_DEVICE = 3;
/** `acp_set_config` is counted apart too: a change of an option must not wait behind the sends and answers filling the budget above. */
export const MAX_OPEN_ACP_SET_CONFIGS_PER_DEVICE = 3;
/**
 * `acp_clone` is counted apart as well: a clone can hold its slot for minutes while git runs, and must neither starve the sends and
 * answers nor wait behind them. One at a time per computer.
 */
export const MAX_OPEN_ACP_CLONES_PER_DEVICE = 1;
/** `acp_commit` runs hooks and a push, so like a clone it can hold its slot for minutes: its own budget, one at a time per computer. */
export const MAX_OPEN_ACP_COMMITS_PER_DEVICE = 1;
/** `acp_restore` writes to the person's folder and can run past the claim lease (a copy of the current state is taken first): its own budget, one at a time per computer. */
export const MAX_OPEN_ACP_RESTORES_PER_DEVICE = 1;
/** `acp_move` makes a worktree and copies files, which can run past the claim lease: its own budget, one at a time per computer. */
export const MAX_OPEN_ACP_MOVES_PER_DEVICE = 1;
/** `acp_handoff` reads a whole folder and pushes a branch: its own budget, one at a time per computer. */
export const MAX_OPEN_ACP_HANDOFFS_PER_DEVICE = 1;
/** `acp_retire` ends an agent, commits and deletes a folder: its own budget, for the others of two runs of three agents at once. */
export const MAX_OPEN_ACP_RETIRES_PER_DEVICE = 4;
/** A Diagnostics page asks again and again: its own budget, for a page on the phone and one in the browser that both show Now and History. */
export const MAX_OPEN_ACP_USAGE_READS_PER_DEVICE = 4;
/** A Stop on that page: apart from what it reads, which must not hold one up. */
export const MAX_OPEN_ACP_USAGE_STOPS_PER_DEVICE = 2;

/**
 * The sign-in calls another device sends (`devices/auth.ts`) are counted apart as well, so a sign-in that waits for the person never holds one of
 * the three slots a send, an answer or a Stop needs. A wait is chained by the backend while the sign-in waits: one open at a time, and room for a
 * cancel or a sign-out beside it.
 */
export const MAX_OPEN_ACP_AUTH_CALLS_PER_DEVICE = 2;

/** The sign-in call kinds; each is signed with no thread. */
export const ACP_AUTH_TOOLS: ReadonlyArray<string> = ["acp_auth_status", "acp_auth_start", "acp_auth_step"];

/** The coding-agent call kinds, and the only names `isAcpTool` takes for one. A device cannot advertise any of them as a tool. */
export const ACP_TOOLS: ReadonlyArray<string> = [
    ...ACP_AUTH_TOOLS,
    "acp_start",
    "acp_send",
    "acp_cancel",
    "acp_permission_answer",
    "acp_answer",
    "acp_set_config",
    "acp_clone",
    "acp_commit",
    "acp_restore",
    "acp_move",
    "acp_handoff",
    "acp_retire",
    "acp_usage_read",
    "acp_usage_stop",
];

/** The calls of a Diagnostics page that is open on another device (`usage.ts`): no thread, and an answer that is never kept with the call. */
export const ACP_USAGE_TOOLS: ReadonlyArray<string> = ["acp_usage_read", "acp_usage_stop"];

/** The tools a computer that runs background commands advertises (`jobs.ts`). The stop's presence is that capability. */
export const SHELL_JOB_STOP_TOOL = "shell_job_stop";
export const SHELL_JOB_OUTPUT_TOOL = "shell_job_output";

/** Commands of one chat that wake it, each counted until its end was taken (`MAX_WAKES` in `jobs.rs`). */
export const MAX_WAKES_PER_THREAD = 2;
/** How long a command that wakes its chat may run: what one that names no time gets, and the most it may ask for (`WAKE_LIFETIME`). */
export const WAKE_DEFAULT_MINUTES = 30;
export const WAKE_MAX_MINUTES = 120;
/** How long the computer keeps a report nobody took (`REPORT_KEPT` in `jobs.rs`). */
export const WAKE_REPORT_KEPT_MS = 60 * 60_000;
/** How much of its output the woken turn gets: the last of it (`WAKE_OUTPUT_BYTES`). */
export const MAX_WAKE_OUTPUT_BYTES = 8 * 1024;

/** The most commands a computer runs in the background at once (`MAX_RUNNING` in `jobs.rs`). */
export const MAX_DEVICE_SERVERS = 4;

/** What the computer answers for a job it does not have (`NO_SUCH_JOB` in `jobs.rs`, pinned by `constants.test.ts`). */
export const NO_SUCH_JOB_ERROR = "there is no such background command in this chat (it may have been stopped or have expired)";

export const GLOBAL_INSTRUCTIONS_LIST_TOOL = "instructions_list";
export const GLOBAL_INSTRUCTIONS_READ_TOOL = "instructions_read";

/**
 * Whether a device call is one of the two that carry the person's local instruction files (`../global-instructions.ts`).
 * Only a click in project settings starts one: a manifest never offers them to a chat and `createDeviceCall` never signs one.
 */
export const isGlobalInstructionsTool = (toolName: string): boolean => toolName === GLOBAL_INSTRUCTIONS_LIST_TOOL || toolName === GLOBAL_INSTRUCTIONS_READ_TOOL;

export const COMPUTER_SKILLS_LIST_TOOL = "skills_list";
export const COMPUTER_SKILLS_READ_TOOL = "skills_read";

/** Whether a device call lists or reads the skills in the person's home folder (`../computer-skills.ts`), started by a click in their skill settings. */
export const isComputerSkillsTool = (toolName: string): boolean => toolName === COMPUTER_SKILLS_LIST_TOOL || toolName === COMPUTER_SKILLS_READ_TOOL;

/**
 * The calls that read the person's own files outside every shared folder. Only a click in the settings starts one, and the computer's prompt says so:
 * a manifest never offers them to a chat, `createDeviceCall` never signs one, and an admin acting as the person never sees what one answered.
 */
export const isSettingsTool = (toolName: string): boolean => isGlobalInstructionsTool(toolName) || isComputerSkillsTool(toolName);

/**
 * A claimed `acp_*` call is a lease: not completed within this, it goes back to `pending` and can be claimed
 * again until its deadline (acp-agent-host.md §4.1). The desktop writes its receipt within a second or two
 * of the claim, so this covers a relay or main process that died in between. An `acp_clone` answers when git ends, so its first window's
 * result is still taken after the lease lapsed, until another window claims it (`completeDeviceCall`); so is an `acp_commit`'s. A guess, not a measurement: the latency it should be set from is the S4 throttling
 * record (`acp-s4-throttling.md`).
 */
export const ACP_CLAIM_LEASE_MS = 30_000;

/** Offers a manifest may carry; the desktop sends at most the same number. */
export const MAX_MANIFEST_OFFERS = 50;

/** Approval wait + run, from creation. Also the envelope's `expiresAt`. */
export const DEVICE_CALL_DEADLINE_MS = 5 * 60_000;

/** Open (`pending` + `claimed`) calls one device may hold; a looping model cannot stack prompts. */
export const MAX_OPEN_CALLS_PER_DEVICE = 3;

/** Device calls one tool-set build (one agent run) may make. */
export const MAX_DEVICE_CALLS_PER_RUN = 20;

/** Paired devices per user. */
export const MAX_DEVICES_PER_USER = 10;

/** Tool output kept and handed to the model. */
export const MAX_DEVICE_OUTPUT_BYTES = 64 * 1024;

/** How long a picture of a simulator's screen stays in its call when no run comes for it: a run polls every few seconds. */
export const DEVICE_PICTURE_KEPT_MS = 10 * 60_000;

/** A call's JSON input. */
export const MAX_DEVICE_INPUT_BYTES = 32 * 1024;

/**
 * The whole JSON input of an `acp_send` that carries a `context` (the account's guidance for the agent): the person's
 * prompt and handoff keep the base cap's room, the context adds its own. Any other call and a send without a context stay at
 * {@link MAX_DEVICE_INPUT_BYTES}; a send with a context to a computer that cannot take one is refused outright.
 */
export const MAX_ACP_SEND_INPUT_BYTES = MAX_DEVICE_INPUT_BYTES + HOST_CONTEXT_MAX_BYTES;

/** Manifest caps. */
export const MAX_MANIFEST_TOOLS = 64;
export const MAX_MANIFEST_DESCRIPTION_CHARS = 2000;
export const MAX_MANIFEST_SCHEMA_BYTES = 16 * 1024;
export const MAX_MANIFEST_BYTES = 256 * 1024;

/**
 * The oldest backend<->desktop protocol (`BACKEND_PROTOCOL_VERSION` in `packages/device-core/src/envelope.rs`, not the
 * SSH host's wire version) a computer may report in its signed manifest and still be handed calls. A manifest without one
 * predates the report and is let through; one below this gets an update notice instead of calls it would fail.
 * `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_DEVICE_PROTOCOL = 3;

/**
 * The first protocol whose `acp_send` takes a `context`. Unlike {@link MIN_DEVICE_PROTOCOL}, a manifest that reports none is
 * NOT capable: an older build accepts the call and drops the unknown key silently. `constants.test.ts` pins it at or below the
 * Rust constant.
 */
export const MIN_CONTEXT_PROTOCOL = 4;

/**
 * The first protocol that knows `acp_commit`. An older build refuses an unknown `acp_*` name without signing a result, so the call
 * would run to its deadline: a manifest that reports none is NOT capable (as for {@link MIN_CONTEXT_PROTOCOL}). `constants.test.ts`
 * pins it at or below the Rust constant.
 */
export const MIN_COMMIT_PROTOCOL = 5;

/**
 * The first protocol whose `acp_commit` takes a `plan` and a `planToken` (several commits from one set of changes). An older build drops the
 * token and would commit without comparing the files with what the person was shown, so neither goes to a computer below this (one at
 * {@link MIN_ASKING_START_PROTOCOL} included): a manifest that reports none is NOT capable. `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_COMMIT_PLAN_PROTOCOL = 27;

/**
 * The first protocol whose `acp_start` takes a `worktree`. An older build reads the named keys of a start and drops the rest, so it would
 * start the thread in the shared folder itself: a manifest that reports none is NOT capable, and the backend never sends a start that asks
 * for a worktree to a computer below this (as for {@link MIN_CONTEXT_PROTOCOL}). It is the `BACKEND_PROTOCOL_VERSION` of the desktop release
 * that ships worktrees. `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_WORKTREE_PROTOCOL = 6;

/**
 * The first protocol whose `acp_commit` takes a `worktreeId`. A build below it reads only the keys it knows and drops this one, so it
 * would commit the thread's files in the shared folder, which is another tree. A commit for a worktree thread therefore goes only to a
 * computer that reports this: a manifest that reports none is NOT capable. `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_WORKTREE_COMMIT_PROTOCOL = 7;

/**
 * The first protocol whose desktop verifies a files ticket (the `files` signing domain) and reports the folders whose files view
 * is on. An older build refuses an unknown call kind without signing a result, so a ticket is never signed for a computer below
 * this, and a manifest that reports none is NOT capable. It is the `BACKEND_PROTOCOL_VERSION` of the desktop release that ships
 * the view. `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_FILES_PROTOCOL = 8;

/**
 * The first protocol whose desktop answers `acp_restore` and posts `checkpoint` events: the `BACKEND_PROTOCOL_VERSION` of the desktop release that wires
 * file checkpoints into turns. An older build validates the call but never answers it (or does not know it), so a restore sent to it would run to its
 * deadline: a manifest below this, or one that reports none, is NOT capable, and it is the only switch the backend has for a file checkpoint control.
 * `constants.test.ts` pins it at or below the Rust constant, and above the files-view protocol.
 */
export const MIN_CHECKPOINT_PROTOCOL = 9;

/**
 * The first protocol whose desktop answers `acp_move` (a plan and an apply). An older build never signs a result for an unknown `acp_*` call, so a move
 * sent to it would run to its deadline: a manifest below this, or one that reports none, is NOT capable. `constants.test.ts` pins it at or below the Rust
 * constant, and above the checkpoint protocol.
 */
export const MIN_MOVE_PROTOCOL = 10;

/**
 * The first protocol whose desktop answers the sign-in calls (`acp_auth_*`). An older build never signs a result for an `acp_*` name it does not know,
 * so the call would run to its deadline: a manifest below this, or one that reports none, is NOT capable. `constants.test.ts` pins it at or below the Rust
 * constant and above the move protocol.
 */
export const MIN_AUTH_PROTOCOL = 11;

/**
 * The first protocol whose desktop answers `skills_list` and `skills_read`. An older build answers a tool it does not know with an error, which would
 * read as a failed look: one below this, or one that reports none, is told to update instead. `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_COMPUTER_SKILLS_PROTOCOL = 12;

/**
 * The first protocol whose desktop answers `acp_handoff`, reports what stands for a folder's repository, and takes a start's `worktree.handoff`. An older
 * build never signs a result for the call, and would refuse the start: a manifest below this, or one that reports none, is NOT capable, whether it is
 * the computer the work is on or the one it goes to. `constants.test.ts` pins it at or below the Rust constant and above the
 * sign-in protocol.
 */
export const MIN_HANDOFF_PROTOCOL = 13;

/**
 * The first protocol whose desktop takes a start's `worktree.startBranches`. An older build refuses a start with a key it does not know, so the
 * branches are left out for one below this, or one that reports none, and its worktree starts from the folder's own commit as before.
 * `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_START_BRANCH_PROTOCOL = 14;

/**
 * The first protocol whose desktop takes a send's `steer: { turnId }`: words added to the running turn. An older build drops a key it does not know and
 * would run the words as a second prompt behind the turn, so a steer goes only to one that reads it. `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_STEER_PROTOCOL = 15;

/**
 * The first protocol whose desktop reads a steer's `report: true` and posts the steer events (`steer` in the turn, `steer_outcome` turn-less) in place of the
 * labelled quote it used before. A desktop below it refuses a steer that carries the key, so the backend signs it only at this protocol or above; a backend that
 * does not know the events never signs it, so a desktop never posts an event an older backend would refuse (a refused turn post ends the turn's posting).
 * `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_STEER_EVENT_PROTOCOL = 16;

/**
 * The first protocol whose core reads a start's `resumed: true`: the chat goes on in the agent session Neore itself had open before it stopped, so its
 * requests may be allowed from another device. An older core drops the key and refuses every remote allow of a session that loads a saved one, so the
 * backend signs the key, and offers the allow, only at this protocol or above. `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_RESUMED_ALLOW_PROTOCOL = 17;

/**
 * The first protocol whose desktop takes a start's `worktree.only` (the approved folder itself is no answer) and reports how many worktrees a folder still
 * takes. An older build refuses a start with a key it does not know, and without the key it would open the agent in the folder itself when that is no
 * repository with a commit, so several agents with one task are never sent to it. `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_WORKTREE_ONLY_PROTOCOL = 18;

/**
 * The first protocol whose desktop takes a start's `model`: the session opens on that model or not at all. An older build drops the key and would answer on the
 * agent's default model, so a start that needs one is never sent to it. `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_START_MODEL_PROTOCOL = 19;

/**
 * The first protocol whose desktop answers `acp_retire`, and keeps the run a worktree is made for (a start's `worktree.run`), which it judges that call by. An
 * older build never signs a result for the call and refuses a start with a key it does not know, so neither is sent to one. `constants.test.ts` pins it at or
 * below the Rust constant.
 */
export const MIN_RETIRE_PROTOCOL = 20;

/**
 * The first protocol whose desktop answers `acp_usage_read` and `acp_usage_stop`. An older build never signs a result for them: one below this, or one that
 * reports none, is told to update instead. `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_USAGE_PROTOCOL = 21;

/** How long such a call waits for its computer: whoever asked has given up by then, and a page that is still open asks again. */
export const USAGE_CALL_DEADLINE_MS = 30_000;

/** The longest an answer about what a computer's programs use is kept when nobody took it. */
export const USAGE_ANSWER_KEPT_MS = 60_000;

/**
 * The first wire protocol (`BACKEND_PROTOCOL_VERSION` in `device-core/src/envelope.rs`) that takes a call an API key made: an envelope of version 2 with an
 * `origin`. An older build reads version 1 alone and refuses it without a word, so none is sent there. Unreported is NOT capable.
 */
export const MIN_KEY_START_PROTOCOL = 22;

/**
 * The first protocol whose desktop takes a run nobody is there for: a call with an `origin` of the kind `unattended`. An older build does not know the kind, or not every source, and
 * refuses the call without a word, so none is sent there. Unreported is NOT capable.
 */
export const MIN_UNATTENDED_PROTOCOL = 24;

/**
 * The first protocol whose desktop has a switch of its own for runs that bring what others wrote (the manifest's `othersSwitchId`), and lets no rule answer in one. An older
 * build would. Unreported is NOT capable.
 */
export const MIN_WEBHOOK_RUN_PROTOCOL = 25;

/**
 * The first protocol whose desktop takes a start's `asks: true`: the session opens in the mode in which its agent asks the person, or not at all. An older build drops
 * the key and would open the agent in a mode of its own, which can decide by itself, so a start that needs it is never sent there. Unreported is NOT capable.
 * `constants.test.ts` pins it at or below the Rust constant.
 */
export const MIN_ASKING_START_PROTOCOL = 26;

/** A sign-in attempt's row is ended by the reaper this long after it started: the desktop's own deadline (10 minutes) and a margin for the last wait. */
export const AGENT_SIGN_IN_DEADLINE_MS = 11 * 60_000;

/** A sign-in attempt's row is deleted this long after it started. It holds no link or code by then. */
export const AGENT_SIGN_IN_RETENTION_MS = 7 * 24 * 60 * 60_000;

/**
 * How long a files ticket lives from the time it is signed. The computer refuses a life longer than this (`FILES_TICKET_LIFETIME_MS` in
 * `device-core/src/envelope.rs`); `acp/files.test.ts` pins the two equal.
 */
export const FILES_TICKET_LIFETIME_MS = 5 * 60_000;

/** A signed manifest or result older (or further ahead) than this is refused. */
export const DEVICE_SIGNATURE_WINDOW_MS = 10 * 60_000;

/** Audit rows older than this are pruned by the housekeeping sweep. */
export const DEVICE_CALL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Poll backoff while a tool waits for its call. */
export const DEVICE_POLL_INITIAL_MS = 250;
export const DEVICE_POLL_MAX_MS = 2000;

/** Projects one device can be limited to. */
export const MAX_DEVICE_SCOPE_PROJECTS = 50;

/** The `data.code` of the refusal for an account that holds as many devices as it may; the pairing route tells the machine to wait on it. */
export const DEVICE_LIMIT_CODE = "DEVICE_LIMIT";

/** The `data.code` of the refusal for a pairing code whose device was revoked: final, the code never pairs again. */
export const PAIRING_REVOKED_CODE = "PAIRING_REVOKED";

/** The refusal of a code, of a machine or of the CLI, whose approving sign-in has ended. */
export const ENDED_APPROVAL_MESSAGE = "The sign-in that approved this code has ended. Start again with a new code.";

/**
 * How long a revoked pairing code is remembered. A code lives 30 minutes (`auth/cli-device-auth.ts`), and a restored
 * code keeps its expiry, so after this no poll can present it again; the margin covers clock skew between stores.
 */
export const PAIRING_REVOCATION_RETENTION_MS = 2 * 60 * 60_000;

/** Longest `appVersion` the backend keeps; a longer or malformed value is ignored and never fails the manifest update. */
export const MAX_APP_VERSION_LENGTH = 40;

/** Longest `appVersion` the manifest call accepts at all; a value between this and the one above is ignored, a longer one is refused. */
export const MAX_APP_VERSION_INPUT_LENGTH = 256;

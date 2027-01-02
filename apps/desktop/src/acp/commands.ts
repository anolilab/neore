/**
 * The coding-agent commands the backend sends (`acp_start`, `acp_send`, `acp_cancel`, `acp_permission_answer`, `acp_set_config`, `acp_clone`, ...;
 * acp-agent-host.md §4.1), from the relayed envelope to the signed result.
 *
 * The core verifies and decides what may be done (`device-core/src/acp_call.rs`); this carries it out, in an order
 * that makes a redelivery safe:
 *
 * 1. the core checks the call and hands back the command, spending no nonce;
 * 2. **the receipt is written, durably, before the command is acted on**, keyed by the signed call id;
 * 3. the command is acted on;
 * 4. the core signs the result, which the page completes the call with.
 *
 * A call whose claim lapses is delivered again under the same envelope. Killed between the claim and step 2, the
 * redelivery finds no receipt and runs the command, once. Killed after step 2, it finds the receipt and is
 * acknowledged without running again, whatever happened to the command after the receipt (a command the process
 * did not finish acting on is lost, and the turn it belonged to ends through the backend's own timeouts).
 *
 * The receipt log is the replay defence for these calls: a captured envelope can be delivered again, and finds
 * its receipt, until the envelope expires. Receipts are kept for that long and a little more.
 *
 * **A command that is not carried out yet stays in the log.** `start` and `send` are kept with their signed envelope
 * until they are acted on (acp-agent-host.md §4.6): a `send` for a session that is still opening is held by the
 * caller (`early-sends.ts`) and the receipt says so (`apply` answers {@link HELD}); a `start` is acted on when its
 * agent has opened, or failed to. {@link HostCommands.recover}, at app start, runs the ones a dead process left in
 * that state, once: it checks the envelope with the core again (consent revoked meanwhile, expiry), and a command
 * that has been acted on has its envelope removed, so the prompt text does not stay on disk. The window between a
 * command being acted on and that write is not atomic: a process killed inside it acts on the command twice. Not on a prompt nobody typed: the core
 * keeps the id of each such call whose prompt left, and refuses it from then on (`already_sent`).
 */
import { mkdir, readFile, rename } from "node:fs/promises";
import path from "node:path";

import { ReplacedNotSyncedError, writeFileAtomic } from "../atomic-file";
import type { Signed } from "../device/types";
import type { Period } from "../device/usage/view";
import type { HandoffRequest } from "./handoff/types";
import type { OriginCall, OriginRefusal } from "./origin-prompts";
import type { HostAnswer } from "./question";
import type { RetireRequest } from "./retire";
import type { StartModel } from "./start-model";

/** Receipts outlive their envelope by this much, so clock skew cannot reopen a call. */
const KEEP_AFTER_EXPIRY_MS = 10 * 60_000;
/** The backend allows three open commands per device and each lives five minutes, so this is far more than can be live. */
const MAX_RECEIPTS = 1000;

/**
 * The longest a signed command stays valid (the backend's `DEVICE_CALL_DEADLINE_MS`), plus the same skew margin.
 * A receipt log that cannot be read is set aside and commands wait this long: by then every command it could have
 * held a receipt for has expired, so starting empty cannot run one again.
 */
const UNREADABLE_LOG_WAIT_MS = 5 * 60_000 + KEEP_AFTER_EXPIRY_MS;

/** The thread's worktree a start asks for, as the core judged it (`StartWorktree` in `acp_worktree.rs`). */
export interface StartWorktree {
    baseBranch?: string;
    branch?: string;
    /** The work of another computer the new worktree starts from; never with a branch. */
    handoff?: StartHandoff;
    id: string;
    /** The approved folder itself is no answer: with no worktree to be had, no agent starts. For a chat that is one of several with the same task. */
    only?: true;
    /** The run the chat is one of: kept with the worktree this start makes. */
    run?: string;
    /** The branch new work starts from in each repository of the project; never with a branch or a handoff. */
    startBranches?: ReadonlyArray<StartBranch>;
}

/** The branch new work in one repository of the project starts from (`StartBranch` in `acp_worktree.rs`). */
export interface StartBranch {
    branch: string;
    repository: string;
}

/** A handoff branch by its id, with the keyed hashes of the repository it is on and of the commit it holds (`handoff/repo-key.ts`). */
export interface StartHandoff {
    id: string;
    repoKey: string;
    seal: string;
}

export type AcpCommand =
    /** Another device's sign-in calls (`remote-auth.ts`); the core judged the switch, the agent and the method. */
    | { agentKey: string; kind: "authStart"; methodId: string }
    | { agentKey: string; kind: "authStatus" }
    | { action: "cancel" | "sign_out" | "wait"; agentKey: string; attemptId?: string; kind: "authStep"; seen: number }
    | { keepQueue?: boolean; kind: "cancel"; sessionId: string; turnId: string }
    | { directory: string; folderId: string; folderLabel: string; folderPath: string; kind: "clone"; url: string }
    | {
          folderId: string;
          folderLabel: string;
          /** The approved repository; with a worktree, only the repository it belongs to. */
          folderPath: string;
          kind: "commit";
          message: string;
          paths: string[];
          /** The plan of several commits this is one of; the core judged its shape. */
          planToken?: string;
          /** Set by the core when the call named the thread's worktree and the core found it registered. */
          worktree?: { id: string; path: string };
      }
      /** Reads how the files stand for several commits (`commit.ts#planCommit`): commits nothing. */
      | { folderId: string; folderLabel: string; folderPath: string; kind: "commitPlan"; paths: string[]; worktree?: { id: string; path: string } }
      /** Plans, captures or deletes the branch that carries a session's work to another computer (`handoff/`); the core judged every id. */
      | (HandoffRequest & { kind: "handoff" })
      | {
          agentKey: string;
          folderId: string;
          folderLabel: string;
          folderPath: string;
          kind: "move";
          mode: "apply" | "plan";
          sessionId: string;
          /** An apply names the plan it confirms and the worktree it asks for; the core judged both. */
          token?: string;
          worktree?: { id: string; prefix?: string };
      }
      | { kind: "permissionAnswer"; optionId: string; requestId: string; sessionId: string }
      | { kind: "permissionDecline"; requestId: string; sessionId: string }
      /** The person's answer to a form question (`acp_answer`): ids and values only, checked by the core against the question when it is taken. Not replayable and not logged. */
      | { answers: HostAnswer[]; kind: "questionAnswer"; requestId: string; sessionId: string }
      | { kind: "questionDecline"; requestId: string; sessionId: string }
      /** Ends one chat of a run and takes its worktree away once its work is committed (`retire.ts`). Ids only. */
      | (RetireRequest & { kind: "retire" })
      | {
          /** One block of the checkpoint turn's diff, by fingerprint, to undo or with `redo` to put back. */
          block?: string;
          checkpointId: string;
          dryRun: boolean;
          folderId: string;
          folderLabel: string;
          folderPath: string;
          kind: "restore";
          planToken?: string;
          redo?: boolean;
          /** Indexes of the plan's rows the person ticked, never paths. */
          selected: number[];
          worktree?: { id: string; path: string };
      }
      | { asWritten?: boolean; context?: string; holdToAsking?: boolean; keepStanding?: boolean; keyWords?: boolean; kind: "send"; sessionId: string; steerReport?: boolean; steerTurnId?: string; text: string; turnId: string }
      | { kind: "setConfig"; optionId?: string; sessionId: string; valueId: string }
      | {
          agentKey: string;
          agentLabel: string;
          /** The session opens in the mode in which its agent asks the person, or not at all. */
          asks?: boolean;
          folderId: string;
          folderLabel: string;
          folderPath: string;
          forkSessionId?: string;
          kind: "start";
          /** The model the session must be on before its first prompt leaves. */
          model?: StartModel;
          nativeSessionId?: string;
          sessionId: string;
          threadId: string;

          /**
           * The thread's own worktree, when the start asks for one (the core judged it: `acp_worktree.rs`). Set, the agent runs in that worktree
           * and in no other folder: `folderPath` is the approved folder it belongs to, only the place the worktree is made beside.
           */
          worktree?: StartWorktree;
      }
      /** What a Diagnostics page on another device asks (`device/usage/remote.ts`), and a Stop on it: a session, never a process. */
      | { kind: "usageRead"; view: Period | "now" }
      | { force: boolean; kind: "usageStop"; sessionId?: string };

interface Prepared {
    callId: string;
    command: AcpCommand | null;
    /** The device the call was made for: this computer, or one of its servers. */
    deviceId?: string;
    expiresAt: number;
    /** The core's guidance epoch when the call was prepared; absent for a core that does not say. */
    guidanceEpoch?: number;
    /** What made the call, when it was not the person. */
    origin?: Omit<OriginCall, "callId">;
    pairingEpoch: number;
    refusal: string | null;
    /** The server's name when the command is for a server; null for this computer. */
    server?: string | null;
}

/** The part of the core these steps use. */
export interface CommandCore {
    acpPrepare: (envelope: string, signature: string) => string;
    acpSign: (envelope: string, signature: string, outcome: string) => string;
    /** The signed result of a carried-out commit, with the one line it made (`acpSignDetail` in the core). */
    acpSignDetail: (envelope: string, signature: string, detail: string) => string;
    /** The signed result of an `acp_restore`: the one closed document (a plan's rows, or a phrase with counts) the core checks before it signs. */
    acpSignList: (envelope: string, signature: string, body: string) => string;
    /** Moves with a pairing or an unpair, and with nothing else. */
    pairingEpoch: () => number;
}

/** What a command's `apply` is told about its call. */
export interface AppliedCall {
    callId: string;
    /** The server's device id when the command is for one of this computer's servers; absent for this computer. */
    deviceId?: string;
    expiresAt: number;
    /** The core's guidance epoch when the call was prepared: a command that carries guidance is dropped at dispatch if it has moved. */
    guidanceEpoch?: number;
    /** What made the call, when it was not the person: its prompt is judged again right before the agent gets it (`origin-prompts.ts`). */
    origin: OriginCall | undefined;
    /** The core's pairing epoch when the call was prepared: a start in a worktree is called off once it has moved. */
    pairingEpoch: number;
    /** The server's name, with `deviceId`. */
    server?: string;
    /** The thread the backend made the call for; absent only for an envelope that carried none. */
    threadId?: string;
}

/**
 * `apply` carried out a restore or a move and answers with its closed document (`checkpoints/answer.ts`, `move/answer.ts`). A plan's list may hold paths, so it is held in
 * memory until it is signed and no receipt keeps it; an apply's document (a phrase and two counts, `keep`) is kept in the receipt like a commit's
 * detail, so a redelivery after a lost answer signs the same result.
 */
export interface Answered {
    keep?: true;
    list: string;
}

/** `apply` kept the command for later (a send for a session that is not open yet): the call is acknowledged, the receipt stays open until {@link HostCommands.finished}. */
export interface Held {
    held: true;
}

/** A `send` that was held past its envelope's expiry, found by {@link HostCommands.recover}: its stream must end with an error. */
export interface LapsedSend {
    /** The device the envelope was made for: this computer, or a server. */
    deviceId?: string;
    sessionId: string;
    threadId: string;
    turnId: string;
}

export interface CommandOptions {
    /** Acts on a command and answers `accepted`, or the reason it was not carried out. Throws to refuse with the error's message. */
    apply: (command: AcpCommand, call: AppliedCall) => Answered | Held | Promise<Answered | Held | string> | string;
    core: CommandCore;
    /** Told of a held `send` whose session no replayed start will open: it may have run before the app went down. */
    interrupted?: (send: LapsedSend) => void;
    /** Told of a held `send` that expired while the app was down. */
    lapsed?: (send: LapsedSend) => void;
    log?: (message: string) => void;
    now?: () => number;
    /** Under the app's data folder. */
    receiptFile: string;
    /** Told of a held `send` that will not run: the core would not allow it any more, or the start it waited for was refused. */
    refused?: (send: LapsedSend, reason: string) => void;
}

/** An error from a receipt write that failed after the file was replaced, and only making that durable failed: the file now holds the new content. */
const renamedError = (cause: unknown): Error => Object.assign(new Error("the receipt log was replaced but its folder could not be synced", { cause }), { renamed: true });

const isRenamed = (error: unknown): boolean => error instanceof Error && "renamed" in error;

export const ACCEPTED = "accepted";
/** The core's word for a call whose prompt the agent had already. */
const ALREADY_SENT: OriginRefusal = "already_sent";

/** The reason a send with account guidance is refused while the person's switch for it is off; the core refuses with the same token. */
export const CONTEXT_OFF = "context_off";
/** What a redelivered option change is refused with when the app went down before the agent answered it. */
const INTERRUPTED = "the app restarted before the agent answered, so the change may or may not have been made";

/**
 * What a redelivered steer is refused with after a restart: the words ran apart from the call, so the computer cannot tell whether the agent took them. It begins
 * with the word the backend reads (`STEER_INTERRUPTED_REASON`), which keeps the words out of the person's box, since the agent may have them.
 */
const STEER_INTERRUPTED = "interrupted: the app restarted before it could tell whether the agent took the message";

/** What a redelivered clone is refused with when the app went down before the clone ended: the new folder may be there, whole or not. */
const CLONE_INTERRUPTED = "the app restarted before the clone finished, so the folder may or may not be there";

/** What a redelivered restore is refused with when the app went down before it ended: files may or may not have been put back. A fixed phrase the backend maps. */
export const RESTORE_INTERRUPTED = "interrupted";

/**
 * The calls that answer with a closed document the core signs (`acpSignList`): a restore's, a move's, a handoff's and a retire's. A sign-in call's document is
 * held in memory until it is signed like a restore's plan, and no receipt keeps it (it may hold a sign-in link): a redelivery after it
 * was signed answers a bare `accepted`, which the backend cannot read as a document: it ends that attempt (or notes the failed ask) and the person starts again.
 */
const DOCUMENT_TOOLS: ReadonlySet<string> = new Set(["acp_handoff", "acp_move", "acp_restore", "acp_retire"]);

/** What a restore whose answer the core would not sign is refused with: the backend reads any word it does not know as a failure. */
const RESTORE_FAILED = "failed";

/** What a redelivered commit is refused with when the app went down before it ended: the commit or the push may or may not have been made. */
export const COMMIT_INTERRUPTED = "the app restarted before the commit finished, so the commit or the push may or may not have been made";

/**
 * A carried-out commit's outcome: `accepted`, a tab, and the one line it made (branch, commit id, address). The receipt keeps this
 * string where a refusal goes, so a redelivery after a lost answer signs the same detail again instead of a bare `accepted`.
 */
export const acceptedWith = (detail: string): string => `${ACCEPTED}\t${detail}`;

const detailOf = (outcome: string): string | undefined => (outcome.startsWith(`${ACCEPTED}\t`) ? outcome.slice(ACCEPTED.length + 1) : undefined);

export const HELD: Held = { held: true };

/** The commands worth running after a restart: the others (a cancel, an answer) belong to a turn or request that did not survive it. */
// Words added to a running turn (`steerTurnId`) are not: the turn they were for did not survive a restart, and replayed they would start a prompt.
const isReplayable = (command: AcpCommand): boolean => command.kind === "start" || (command.kind === "send" && command.steerTurnId === undefined);
// A `setConfig` and a `clone` are not replayed: a `setConfig` names the option as it stood when the person chose, and the receipt log alone stops a second run.

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a relayed envelope is a coding-agent command. Routing only: the core verifies it before anything is done. */
export const isAcpEnvelope = (envelope: string): boolean => {
    try {
        const parsed: unknown = JSON.parse(envelope);

        return isRecord(parsed) && typeof parsed.tool === "string" && parsed.tool.startsWith("acp_");
    } catch {
        return false;
    }
};

/** A failed write must not stop the writes queued behind it. */
const settle = async (write: Promise<void>): Promise<void> => {
    try {
        await write;
    } catch {
        // The caller of that write sees the error.
    }
};

/** What the log keeps of a call: when its envelope expires, why the command was refused if it was, and the signed envelope while it has not been acted on. */
interface Receipt {
    expiresAt: number;
    /** Set from the receipt until the command is acted on. */
    held?: { envelope: string; signature: string };
    refusal?: string;
}

const parsedEnvelope = (envelope: string): Record<string, unknown> => {
    try {
        const parsed: unknown = JSON.parse(envelope);

        return isRecord(parsed) ? parsed : {};
    } catch {
        return {};
    }
};

const threadOf = (envelope: string): string | undefined => {
    const { threadId } = parsedEnvelope(envelope);

    return typeof threadId === "string" && threadId !== "" ? threadId : undefined;
};

/** The core's verdict on a call, with the pairing it was judged under: read at once, since writing the receipt takes a while. */
const prepare = (core: CommandCore, envelope: string, signature: string): Prepared => {
    const prepared = JSON.parse(core.acpPrepare(envelope, signature)) as Omit<Prepared, "pairingEpoch">;

    return { ...prepared, pairingEpoch: core.pairingEpoch() };
};

/** What `apply` is told about a prepared call; a command for a server also names the server. */
const appliedOf = (prepared: Prepared, envelope: string): AppliedCall => {
    return {
        callId: prepared.callId,
        ...(prepared.server != null && prepared.deviceId !== undefined && { deviceId: prepared.deviceId, server: prepared.server }),
        expiresAt: prepared.expiresAt,
        ...(prepared.guidanceEpoch !== undefined && { guidanceEpoch: prepared.guidanceEpoch }),
        origin: prepared.origin && { ...prepared.origin, callId: prepared.callId },
        pairingEpoch: prepared.pairingEpoch,
        threadId: threadOf(envelope),
    };
};

/** The session a held `start` opens, from its stored envelope; "" for anything else. */
const startedSessionOf = (envelope: string): string => {
    const { input, tool } = parsedEnvelope(envelope);

    return tool === "acp_start" && isRecord(input) && typeof input.sessionId === "string" ? input.sessionId : "";
};

/** Whether a stored envelope is a command that carries account guidance (a `send` with a `context`). */
const carriesGuidance = (envelope: string): boolean => {
    const { input } = parsedEnvelope(envelope);

    return isRecord(input) && input.context !== undefined && input.context !== null;
};

/** A held `send`'s ids, from its stored envelope. */
const sendOf = (envelope: string): LapsedSend | undefined => {
    const { deviceId, input, threadId, tool } = parsedEnvelope(envelope);
    const fields = isRecord(input) ? input : {};

    return tool === "acp_send" && typeof threadId === "string" && typeof fields.sessionId === "string" && typeof fields.turnId === "string"
        ? { ...(typeof deviceId === "string" && { deviceId }), sessionId: fields.sessionId, threadId, turnId: fields.turnId }
        : undefined;
};

/** One receipt as the file holds it: `[id, expiresAt]`, plus the refusal, or `[id, expiresAt, null, envelope, signature]` while it is held. */
const entryOf = (callId: string, { expiresAt, held, refusal }: Receipt): (number | string | null)[] => {
    if (held !== undefined) {
        return [callId, expiresAt, null, held.envelope, held.signature];
    }

    return refusal === undefined ? [callId, expiresAt] : [callId, expiresAt, refusal];
};

export class HostCommands {
    /** callId → receipt. In memory first, so two deliveries at once cannot both run. */
    private readonly receipts = new Map<string, Receipt>();

    /** Deliveries being handled now. A second delivery of the same call waits for the first's outcome instead of guessing it. */
    private readonly handling = new Map<string, Promise<string>>();

    /** The document of a restore that was carried out, until `execute` signs it (callId → JSON). Memory only: it may hold relative paths. */
    private readonly lists = new Map<string, string>();

    /** Steers acknowledged by this run: their receipt keeps `STEER_INTERRUPTED` on disk, and only a redelivery after a restart reads it. */
    private readonly acknowledgedSteers = new Set<string>();

    private loaded: Promise<void> | undefined;

    /**
     * Held envelopes that were revoked (their send withdrawn) but whose removal from the log could not be written. The sends are out
     * of every queue, and their failure was posted; only the file still holds them, until {@link settleRevocations} writes it.
     */
    private readonly revoking = new Set<string>();

    /** Set when the receipt log on disk could not be read: no command runs before this time. */
    private unreadableUntil = 0;

    /** Set while `recover` runs: a delivery waits for it, so a redelivered call cannot be acted on twice. */
    private replaying: Promise<void> | undefined;

    /** Why the last replay did not get through the log (it could not be read, or a command in it could not be replayed); `undefined` when it did. */
    private replayFailure: Error | undefined;

    /** Serialises writes of the receipt file; a write never overtakes the one before it. */
    private writing: Promise<void> = Promise.resolve();

    public constructor(private readonly options: CommandOptions) {}

    public async execute(envelope: string, signature: string): Promise<Signed> {
        await this.load();
        await this.replaying;

        const { core } = this.options;
        const prepared = prepare(core, envelope, signature);
        const outcome = await this.outcomeOf(prepared, envelope, signature);
        const detail = detailOf(outcome);
        const list = outcome === ACCEPTED ? this.takeList(prepared.callId) : undefined;

        // A restore's document: the plan's list held in memory, or an apply's phrase and counts kept in the receipt as the detail.
        if (list !== undefined || (detail !== undefined && DOCUMENT_TOOLS.has(String(parsedEnvelope(envelope).tool)))) {
            return await this.signList(prepared.callId, envelope, signature, (list ?? detail) as string);
        }

        return JSON.parse(detail === undefined ? core.acpSign(envelope, signature, outcome) : core.acpSignDetail(envelope, signature, detail)) as Signed;
    }

    /**
     * A held command has been acted on (or failed to be): its envelope leaves the log. A write that fails is left to the next write,
     * unless `strict`: a revocation (a withdrawn send) must be on disk before whoever asked for it goes on, so its failure is thrown.
     */
    public async finished(callId: string, strict = false): Promise<void> {
        const receipt = this.receipts.get(callId);

        if (receipt?.held === undefined) {
            return;
        }

        // Pending before the write starts, so a check made while it is under way does not see nothing to wait for. A guided envelope is
        // pending however it leaves (delivered, withdrawn, refused on a replay): until the file no longer holds it, guidance is not switched on.
        if (strict || carriesGuidance(receipt.held.envelope)) {
            this.revoking.add(callId);
        }

        delete receipt.held;

        try {
            await this.persist();
            this.revoking.delete(callId);
        } catch (error) {
            if (strict) {
                throw error;
            }

            // The next write carries it; at worst a restart acts on the command once more, within its expiry.
        }
    }

    /** Whether a revocation is still waiting to be written to the log (a withdrawn send the file may still hold). */
    public get revocationsPending(): boolean {
        return this.revoking.size > 0;
    }

    /** Writes the log again for revocations that could not be written, and says when it is durable; throws while it still cannot be. */
    public async settleRevocations(): Promise<void> {
        if (this.revoking.size === 0) {
            return;
        }

        // Only the ones this write covers: one made pending while it runs is cleared by its own write.
        const covered = [...this.revoking];

        await this.persist();

        for (const callId of covered) {
            this.revoking.delete(callId);
        }
    }

    /**
     * Acts on the commands a previous run left unfinished, once, starts before sends. Call at app start, before the
     * relay delivers anything: a delivery waits for this. `before` is something the replay must wait for; the gate is
     * up while it is pending, so a delivery arriving in that gap is not acted on ahead of the replay and again by it.
     */
    public async recover(before?: Promise<unknown>): Promise<void> {
        this.replaying = this.replayAfter(before);

        await this.replaying;
    }

    /**
     * Throws unless the log was read and what it held has been dealt with. A recovery that failed is tried again here, on its own, so a
     * log that could not be read at the start (and may still hold a withdrawn guided send) is not taken for a checked one.
     */
    public async verifyLog(): Promise<void> {
        await this.replaying;

        if (this.replayFailure === undefined) {
            return;
        }

        this.replaying = this.replayAfter(undefined);
        await this.replaying;

        if (this.replayFailure !== undefined) {
            throw new Error(`the command log could not be checked: ${this.replayFailure.message}`, { cause: this.replayFailure });
        }
    }

    private takeList(callId: string): string | undefined {
        const list = this.lists.get(callId);

        this.lists.delete(callId);

        return list;
    }

    private async signList(callId: string, envelope: string, signature: string, body: string): Promise<Signed> {
        const { core } = this.options;

        try {
            return JSON.parse(core.acpSignList(envelope, signature, body)) as Signed;
        } catch {
            // A document the core will not sign is never sent as it is: the call is refused with a word the backend reads as a failure. The receipt says so
            // before the answer leaves, so a redelivery signs the same refusal and not a bare `accepted`.
            const receipt = this.receipts.get(callId);

            if (receipt !== undefined) {
                receipt.refusal = RESTORE_FAILED;

                try {
                    await this.persist();
                } catch {
                    // In memory it already holds for this run; a restart reads the receipt the call was received with (`interrupted`), which is no success either.
                }
            }

            return JSON.parse(core.acpSign(envelope, signature, RESTORE_FAILED)) as Signed;
        }
    }

    private async replayAfter(before: Promise<unknown> | undefined): Promise<void> {
        await before;
        await this.replayAll();
    }

    private async outcomeOf(prepared: Prepared, envelope: string, signature: string): Promise<string> {
        const { callId } = prepared;
        // What this call already came to is answered before the core's fresh verdict: a setting changed since (the switch for
        // account guidance, a consent) judges new work only, and a send that was accepted, held or running is not refused
        // for it on redelivery. The core's refusal always carries the call id, so this needs no other signal.
        const running = this.handling.get(callId);

        if (running !== undefined) {
            return await running;
        }

        const known = this.receipts.get(callId);

        if (known !== undefined) {
            // A redelivery: the first delivery got as far as its receipt and is not run again. Carried out, it is
            // acknowledged; refused, it is refused the same way, since the call must end as it did the first time.
            return known.refusal === STEER_INTERRUPTED && this.acknowledgedSteers.has(callId) ? ACCEPTED : (known.refusal ?? ACCEPTED);
        }

        if (prepared.command === null) {
            // The core would not allow it: nothing was acted on, so there is nothing to remember.
            return prepared.refusal ?? "refused";
        }

        // It changes nothing, so a redelivery may run it again. A page asks so often that receipts of it would push out those that stop a second run.
        if (prepared.command.kind === "usageRead") {
            return await this.answer(prepared.command, appliedOf(prepared, envelope));
        }

        const first = this.receive(prepared.command, appliedOf(prepared, envelope), { envelope, signature });

        this.handling.set(callId, first);

        try {
            return await first;
        } finally {
            this.handling.delete(callId);
        }
    }

    /** Carries out a command that needs no receipt, whose answer waits in memory until it is signed. */
    private async answer(command: AcpCommand, call: AppliedCall): Promise<string> {
        try {
            const outcome = await this.options.apply(command, call);

            if (typeof outcome === "string" || !("list" in outcome)) {
                return typeof outcome === "string" ? outcome : ACCEPTED;
            }

            this.lists.set(call.callId, outcome.list);

            return ACCEPTED;
        } catch (error) {
            return (error as Error).message.slice(0, 200) || "refused";
        }
    }

    /**
     * The receipt is on disk before the command is acted on; a refusal is written beside it, so it stays a refusal. A
     * command that can be replayed carries its envelope in the receipt until it has been acted on.
     */
    private async receive(command: AcpCommand, call: AppliedCall, signed: { envelope: string; signature: string }): Promise<string> {
        const { callId } = call;
        // An option change is never replayed, so a restart between this receipt and the agent's answer must not read as done:
        // the receipt says it was cut off until `act` has the answer, and a redelivery is refused with that.
        const receipt: Receipt = {
            expiresAt: call.expiresAt,
            ...(isReplayable(command) && { held: signed }),
            // A plan is answered with what it read: one cut off before that has nothing to answer with.
            ...((command.kind === "setConfig" || command.kind === "commitPlan") && { refusal: INTERRUPTED }),
            ...(command.kind === "send" && command.steerTurnId !== undefined && { refusal: STEER_INTERRUPTED }),
            ...(command.kind === "clone" && { refusal: CLONE_INTERRUPTED }),
            ...(command.kind === "commit" && { refusal: COMMIT_INTERRUPTED }),
            ...(["handoff", "move", "restore", "retire"].includes(command.kind) && { refusal: RESTORE_INTERRUPTED }),
        };

        this.receipts.set(callId, receipt);

        try {
            await this.persist();
        } catch (error) {
            this.receipts.delete(callId);

            throw error;
        }

        return await this.act(command, call);
    }

    /** Acts on a command whose receipt is on disk, and records what came of it. */
    private async act(command: AcpCommand, call: AppliedCall): Promise<string> {
        const receipt = this.receipts.get(call.callId) as Receipt;
        let outcome: Answered | Held | string;

        try {
            outcome = await this.options.apply(command, call);
        } catch (error) {
            outcome = (error as Error).message.slice(0, 200) || "refused";
        }

        const retained = typeof outcome !== "string" && "list" in outcome && outcome.keep === true;

        if (typeof outcome !== "string" && "list" in outcome) {
            if (outcome.keep === true) {
                outcome = acceptedWith(outcome.list);
            } else {
                this.lists.set(call.callId, outcome.list);
                outcome = ACCEPTED;
            }
        }

        if (typeof outcome !== "string") {
            // Kept by the caller: the call is acknowledged and the receipt stays open until `finished`.
            return ACCEPTED;
        }

        if (receipt.held !== undefined && carriesGuidance(receipt.held.envelope)) {
            this.revoking.add(call.callId);
        }

        delete receipt.held;

        if (outcome === ACCEPTED && receipt.refusal === STEER_INTERRUPTED) {
            // Acknowledged now, but not replayable: the receipt on disk keeps the refusal for a redelivery after a restart.
            this.acknowledgedSteers.add(call.callId);
        } else if (outcome === ACCEPTED) {
            delete receipt.refusal;
        } else {
            receipt.refusal = outcome;
        }

        try {
            await this.persist();
            this.revoking.delete(call.callId);
        } catch (error) {
            // The outcome is still signed. Without it on disk, a redelivery after a restart reads as carried out
            // (or, for a command acted on, runs again from its envelope: see the header on the window).
            return await this.afterFailedWrite(call.callId, outcome, error, retained);
        }

        return outcome;
    }

    /**
     * A restore's result is advertised as replayable only once it is durable, so when its receipt could not be written the answer is `interrupted`, and the
     * answer sent must be what a restart reads. If the write failed before the receipt file was replaced, the disk still holds the receipt the call was
     * received with: `interrupted`. If it failed after (the folder sync), the disk holds the result, so the receipt is written again as `interrupted`;
     * when that write fails before its own replacement the disk still holds the result, and then the result is the answer.
     */
    private async afterFailedWrite(callId: string, result: string, failure: unknown, retained: boolean): Promise<string> {
        const receipt = this.receipts.get(callId);

        if (!retained || receipt === undefined) {
            return result;
        }

        receipt.refusal = RESTORE_INTERRUPTED;

        if (!isRenamed(failure)) {
            return RESTORE_INTERRUPTED;
        }

        try {
            await this.persist();
        } catch (error) {
            if (!isRenamed(error)) {
                receipt.refusal = result;

                return result;
            }
        }

        return RESTORE_INTERRUPTED;
    }

    /** A replay that fails is logged, and {@link verifyLog} is told: a delivery waits for it and must not wait for ever. */
    private async replayAll(): Promise<void> {
        try {
            await this.replay();
            this.replayFailure = undefined;
        } catch (error) {
            this.replayFailure = error as Error;
            this.options.log?.(`[acp-host] commands left from the last run could not be replayed: ${(error as Error).message}`);
        }
    }

    private async replay(): Promise<void> {
        await this.load();

        const pending = [...this.receipts].filter(([, receipt]) => receipt.held !== undefined);

        // A session must exist before the message waiting for it is held against it.
        pending.sort(
            ([, first], [, second]) =>
                Number(parsedEnvelope(second.held?.envelope ?? "").tool === "acp_start") -
                Number(parsedEnvelope(first.held?.envelope ?? "").tool === "acp_start"),
        );

        // The sessions a replayed start will open. A held message for any other session is for one that died with the
        // process or whose start has not come back yet: it may already have run, so its turn is interrupted.
        const opening = new Set(pending.flatMap(([, receipt]) => (receipt.expiresAt > this.now() ? [startedSessionOf(receipt.held?.envelope ?? "")] : [])));
        // A start the core refuses on this run opens nothing: the messages held for it fail with its reason.
        const refusedStarts = new Map<string, string>();

        for (const [callId, receipt] of pending) {
            // eslint-disable-next-line no-await-in-loop -- one command at a time, starts first
            await this.replayHeld(callId, receipt, opening, refusedStarts);
        }
    }

    private async replayHeld(callId: string, receipt: Receipt, opening: Set<string>, refusedStarts: Map<string, string>): Promise<void> {
        const { envelope, signature } = receipt.held as { envelope: string; signature: string };
        const send = sendOf(envelope);

        if (receipt.expiresAt <= this.now()) {
            if (send !== undefined) {
                this.options.lapsed?.(send);
            }

            await this.finished(callId);

            return;
        }

        const refusal = send === undefined ? undefined : refusedStarts.get(send.sessionId);

        if (send !== undefined && refusal !== undefined) {
            this.options.refused?.(send, this.wasSent(envelope, signature) ? ALREADY_SENT : refusal);
            await this.finished(callId);

            return;
        }

        if (send !== undefined && !opening.has(send.sessionId)) {
            this.options.interrupted?.(send);
            await this.finished(callId);

            return;
        }

        const refused = await this.replayOne(callId, envelope, signature);
        const started = startedSessionOf(envelope);

        if (refused !== undefined && started !== "") {
            opening.delete(started);
            refusedStarts.set(started, refused);
        }
    }

    /** Whether the core knows that the agent had this message, which nobody typed, before the app stopped: no other reason may be told of it then. */
    private wasSent(envelope: string, signature: string): boolean {
        if (parsedEnvelope(envelope).origin === undefined) {
            return false;
        }

        try {
            return prepare(this.options.core, envelope, signature).refusal === ALREADY_SENT;
        } catch {
            return false;
        }
    }

    /** Answers why the command was dropped, or `undefined` when it was acted on. */
    private async replayOne(callId: string, envelope: string, signature: string): Promise<string | undefined> {
        let prepared: Prepared;

        try {
            // The core checks again what it checked the first time, and consent too: the user may have revoked it since.
            prepared = prepare(this.options.core, envelope, signature);
        } catch (error) {
            const reason = (error as Error).message;

            this.options.log?.(`[acp-host] a command left from the last run was not valid any more and was dropped: ${reason}`);
            this.refuse(envelope, reason);
            await this.finished(callId);

            return reason;
        }

        if (prepared.command === null) {
            const reason = prepared.refusal ?? "refused";

            this.options.log?.(`[acp-host] a command left from the last run is not allowed any more and was dropped: ${reason}`);
            this.refuse(envelope, reason);

            const receipt = this.receipts.get(callId) as Receipt;

            // Pending first, like a withdrawal: a guided envelope the file may still hold keeps guidance from being switched on.
            if (receipt.held !== undefined && carriesGuidance(receipt.held.envelope)) {
                this.revoking.add(callId);
            }

            delete receipt.held;
            receipt.refusal = reason;

            try {
                await this.persist();
                this.revoking.delete(callId);
            } catch {
                // The next write carries it.
            }

            return reason;
        }

        const running = this.act(prepared.command, appliedOf(prepared, envelope));

        this.handling.set(callId, running);

        let outcome: string;

        try {
            outcome = await running;
        } finally {
            this.handling.delete(callId);
        }

        // `apply` threw: `act` recorded a refusal, and a send's turn must end with it like any other refusal.
        if (outcome !== ACCEPTED) {
            this.options.log?.(`[acp-host] a command left from the last run could not be carried out and was dropped: ${outcome}`);
            this.refuse(envelope, outcome);

            return outcome;
        }

        return undefined;
    }

    /** A replayed `send` that was dropped ends its turn with the reason, instead of leaving it to the backend's timeouts. */
    private refuse(envelope: string, reason: string): void {
        const send = sendOf(envelope);

        if (send !== undefined) {
            this.options.refused?.(send, reason);
        }
    }

    private now(): number {
        return (this.options.now ?? Date.now)();
    }

    private async load(): Promise<void> {
        // A failed read is not remembered: the next delivery reads again, rather than the app running without its log.
        this.loaded ??= this.readOnce();

        await this.loaded;

        if (this.now() < this.unreadableUntil) {
            throw new Error("The command receipt log could not be read; coding-agent commands resume once its commands have expired.");
        }
    }

    private async readOnce(): Promise<void> {
        try {
            await this.read();
        } catch (error) {
            this.loaded = undefined;

            throw error;
        }
    }

    private async read(): Promise<void> {
        let text: string;

        try {
            text = await readFile(this.options.receiptFile, "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return;
            }

            throw error;
        }

        let parsed: unknown;

        try {
            parsed = JSON.parse(text);
        } catch {
            parsed = undefined;
        }

        // A file that is there but cannot be trusted is set aside, and commands wait until any it held a receipt for
        // has expired: starting empty at once could run one of them again.
        if (!isRecord(parsed) || !Array.isArray(parsed.receipts)) {
            const aside = `${this.options.receiptFile}.unreadable-${String(this.now())}`;

            await rename(this.options.receiptFile, aside);
            this.unreadableUntil = this.now() + UNREADABLE_LOG_WAIT_MS;
            this.options.log?.(`[acp-host] the command receipt log could not be read; it was moved to ${aside}`);

            return;
        }

        for (const entry of parsed.receipts) {
            if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number") {
                this.receipts.set(entry[0], {
                    expiresAt: entry[1],
                    ...(typeof entry[2] === "string" && { refusal: entry[2] }),
                    ...(typeof entry[3] === "string" && typeof entry[4] === "string" && { held: { envelope: entry[3], signature: entry[4] } }),
                });
            }
        }
    }

    /** Drops what has expired, then writes the log after the writes already queued. Rejects when the file cannot be written. */
    private async persist(): Promise<void> {
        const cutoff = this.now() - KEEP_AFTER_EXPIRY_MS;

        for (const [callId, { expiresAt }] of this.receipts) {
            if (expiresAt < cutoff) {
                this.receipts.delete(callId);
            }
        }

        while (this.receipts.size > MAX_RECEIPTS) {
            const [oldest] = this.receipts.keys();

            this.receipts.delete(oldest as string);
        }

        const write = this.writeAfter(this.writing);

        this.writing = settle(write);
        await write;
    }

    private async writeAfter(previous: Promise<void>): Promise<void> {
        await previous;
        await this.write();
    }

    private async write(): Promise<void> {
        const { receiptFile } = this.options;

        await mkdir(path.dirname(receiptFile), { recursive: true });
        const content = JSON.stringify({ receipts: [...this.receipts].map(([callId, receipt]) => entryOf(callId, receipt)) });

        try {
            // Synced before the rename and the folder after it: the receipt is the only thing that stops a redelivered command running twice.
            await writeFileAtomic(receiptFile, content, { mode: 0o600 });
        } catch (error) {
            throw error instanceof ReplacedNotSyncedError ? renamedError(error.cause) : error;
        }
    }
}

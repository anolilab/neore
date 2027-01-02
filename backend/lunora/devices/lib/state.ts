/**
 * Device and call state shared by the procedures (`functions.ts`) and the
 * internal side (`internal.ts`).
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import {
    ACP_AUTH_TOOLS,
    ACP_CLAIM_WINDOW_MS,
    ACP_TOOLS,
    ACP_USAGE_TOOLS,
    DEVICE_CLAIM_WINDOW_MS,
    DEVICE_ONLINE_WINDOW_MS,
    MIN_CHECKPOINT_PROTOCOL,
    MIN_AUTH_PROTOCOL,
    MIN_COMMIT_PLAN_PROTOCOL,
    MIN_COMMIT_PROTOCOL,
    MIN_COMPUTER_SKILLS_PROTOCOL,
    MIN_CONTEXT_PROTOCOL,
    MIN_DEVICE_PROTOCOL,
    MIN_FILES_PROTOCOL,
    MIN_HANDOFF_PROTOCOL,
    MIN_KEY_START_PROTOCOL,
    MIN_MOVE_PROTOCOL,
    MIN_START_BRANCH_PROTOCOL,
    MIN_ASKING_START_PROTOCOL,
    MIN_START_MODEL_PROTOCOL,
    MIN_RESUMED_ALLOW_PROTOCOL,
    MIN_RETIRE_PROTOCOL,
    MIN_STEER_EVENT_PROTOCOL,
    MIN_STEER_PROTOCOL,
    MIN_UNATTENDED_PROTOCOL,
    MIN_WEBHOOK_RUN_PROTOCOL,
    MIN_USAGE_PROTOCOL,
    MIN_WORKTREE_COMMIT_PROTOCOL,
    MIN_WORKTREE_ONLY_PROTOCOL,
    MIN_WORKTREE_PROTOCOL,
    SHELL_JOB_STOP_TOOL,
} from "./constants";

/** The calls that answer when their work ends, long after the claim window: they keep their open-call slot until their deadline. */
const LONG_RUNNING_ACP_TOOLS: ReadonlySet<string> = new Set(["acp_clone", "acp_commit", "acp_handoff", "acp_move", "acp_restore", "acp_retire"]);

export const isLongRunningAcpCall = (toolName: string): boolean => LONG_RUNNING_ACP_TOOLS.has(toolName);

/** Whether the computer reported (in its signed manifest) a protocol older than the backend still serves. Unreported is not outdated. */
export const isDeviceOutdated = (device: Pick<Doc<"devices">, "hostProtocol">): boolean =>
    device.hostProtocol !== undefined && device.hostProtocol < MIN_DEVICE_PROTOCOL;

/**
 * Whether the computer knows `acp_commit`: it reported a protocol that does. Unreported is NOT capable (the opposite of
 * {@link isDeviceOutdated}): an older build refuses an unknown `acp_*` call without signing a result, so the call would run to its deadline.
 */
export const isCommitCapable = (device: Pick<Doc<"devices">, "hostProtocol">): boolean =>
    device.hostProtocol !== undefined && device.hostProtocol >= MIN_COMMIT_PROTOCOL;

/** What decides whether a computer is the desktop app itself, and which protocol it reported. */
type DeviceKind = Pick<Doc<"devices">, "hostProtocol" | "transport" | "viaDeviceId">;

/** Whether the device is the desktop app itself: not a server over SSH (`viaDeviceId`) and not a machine paired by code (`transport`). */
export const isDesktopApp = (device: Pick<DeviceKind, "transport" | "viaDeviceId">): boolean =>
    device.transport === undefined && device.viaDeviceId === undefined;

/**
 * Whether a thread may run in a worktree on this device: the desktop app itself (not a server over SSH, not a machine paired by code) that
 * reported a protocol which knows the key. Unreported is NOT capable: an older build drops the key and starts in the shared folder.
 */
export const isWorktreeCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_WORKTREE_PROTOCOL;

/**
 * Whether the computer commits in a thread's worktree: the desktop app itself that reported a protocol which reads the commit's `worktreeId`.
 * Unreported is NOT capable: an older build drops the key and would commit in the shared folder.
 */
export const isWorktreeCommitCapable = (device: DeviceKind): boolean => isWorktreeCapable(device) && (device.hostProtocol ?? 0) >= MIN_WORKTREE_COMMIT_PROTOCOL;

/** Whether the computer takes a start that is to run in a worktree or not at all (`worktree.only`). Unreported is NOT capable: an older build refuses the key. */
export const isWorktreeOnlyCapable = (device: DeviceKind): boolean => isWorktreeCapable(device) && (device.hostProtocol ?? 0) >= MIN_WORKTREE_ONLY_PROTOCOL;

/** Why several agents with one task cannot be started in a folder: a server has no worktrees, the app is too old, or the folder's switch is off. */
export type WorktreeRefusal = "outdated" | "unsupported" | "worktrees_off";

/**
 * Why each of several agents with one task could not have a worktree of its own in this folder, as far as the computer has reported it. The one rule for the start
 * and for what the device list tells the picker.
 */
export const worktreeRefusalOf = (device: DeviceKind & Pick<Doc<"devices">, "worktreeFolders">, folderId: string): WorktreeRefusal | undefined => {
    if (!isDesktopApp(device)) {
        return "unsupported";
    }

    if (!isWorktreeOnlyCapable(device)) {
        return "outdated";
    }

    return device.worktreeFolders?.includes(folderId) === true ? undefined : "worktrees_off";
};

/**
 * Whether file checkpoints may be used on this computer: the desktop app itself (not a server over SSH, not a machine paired by code: neither has a window
 * for the folder's switch) that reported a protocol which answers `acp_restore`. Unreported is NOT capable: an older build never signs a result for it.
 */
export const isCheckpointCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_CHECKPOINT_PROTOCOL;

/**
 * Whether one block of a turn's diff may be undone on this computer: one that restores files and says in its signed manifest that it takes
 * a block. A capability of its own, not a protocol number: nothing else follows from it.
 */
export const isBlockUndoCapable = (device: DeviceKind & Pick<Doc<"devices">, "blockUndo">): boolean => isCheckpointCapable(device) && device.blockUndo === true;

/**
 * Whether the computer answers `acp_move`: the desktop app itself (a server over SSH and a machine paired by code run no folder worktrees of the
 * person's own) that reported a protocol which knows it. Unreported is NOT capable: an older build never signs a result for an unknown call.
 */
export const isMoveCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_MOVE_PROTOCOL;

/** Whether the computer sends and takes the work of a chat (`acp_handoff`, a start's `worktree.handoff`): the desktop app itself, with a protocol that knows both. Unreported is NOT capable. */
export const isHandoffCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_HANDOFF_PROTOCOL;

/** Whether the computer can be told which branch a new worktree starts from: the desktop app itself, with a protocol that knows the key. Unreported is NOT capable. */
export const isStartBranchCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_START_BRANCH_PROTOCOL;

/** Whether the computer takes words into a running turn (a send's `steer`): the desktop app itself, with a protocol that knows the key. Unreported is NOT capable. */
export const isSteerCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_STEER_PROTOCOL;

/** Whether the computer reports what became of words added to a turn (a steer's `report: true`): the desktop app itself, at the protocol that reads the key. */
export const isSteerReporting = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_STEER_EVENT_PROTOCOL;

/** Whether the computer takes a call an API key made: the desktop app itself, with a protocol that knows its envelope. Unreported is NOT capable. */
export const isKeyStartCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_KEY_START_PROTOCOL;

/** Whether the computer takes a run nobody is there for: the desktop app itself, with a protocol that knows the kind. Unreported is NOT capable. */
export const isUnattendedCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_UNATTENDED_PROTOCOL;

/** Whether the computer takes one that brings what others wrote, and holds it apart: the desktop app itself, with a protocol that knows the second switch. Unreported is NOT capable. */
export const isWebhookRunCapable = (device: DeviceKind): boolean => isUnattendedCapable(device) && (device.hostProtocol ?? 0) >= MIN_WEBHOOK_RUN_PROTOCOL;

/** The id of the switch-on that lets API keys start agents on this computer, or undefined while it is off, there or by the web. */
export const keySwitchOf = (device: Pick<Doc<"devices">, "keyStarts" | "keyStartsOffFor">): string | undefined =>
    device.keyStarts === device.keyStartsOffFor ? undefined : device.keyStarts;

/** An approved agent in an approved folder of one computer, by the computer's own ids. */
export interface AgentPlace {
    agentKey: string;
    folderId: string;
}

/** The id of the switch-on that lets this agent be started in this folder while nobody is there, or undefined while it is off, there or by the web. */
export const unattendedSwitchOf = (device: Pick<Doc<"devices">, "unattended" | "unattendedOffFor">, { agentKey, folderId }: AgentPlace): string | undefined => {
    const switchId = device.unattended?.find((entry) => entry.agentKey === agentKey && entry.folderId === folderId)?.switchId;

    return switchId === undefined || device.unattendedOffFor?.includes(switchId) === true ? undefined : switchId;
};

/** The same of the switch under it, for runs that bring what others wrote. Never on without the first. */
export const othersSwitchOf = (device: Pick<Doc<"devices">, "unattended" | "unattendedOffFor">, place: AgentPlace): string | undefined => {
    if (unattendedSwitchOf(device, place) === undefined) {
        return undefined;
    }

    const switchId = device.unattended?.find((entry) => entry.agentKey === place.agentKey && entry.folderId === place.folderId)?.othersSwitchId;

    return switchId === undefined || device.unattendedOffFor?.includes(switchId) === true ? undefined : switchId;
};

/** What the computer's signed manifest said of an approved folder: what stands for its repository, whether work may be checked out beside it, and how often still. */
export const folderFactsOf = (
    device: Pick<Doc<"devices">, "folderRepoKeys" | "worktreeFolders" | "worktreesLeft">,
    folderId: string,
): { repoKey?: string; worktrees: boolean; worktreesLeft?: number } => {
    const repoKey = device.folderRepoKeys?.find((entry) => entry.folderId === folderId)?.key;
    const left = device.worktreesLeft?.find((entry) => entry.folderId === folderId)?.left;

    return {
        worktrees: device.worktreeFolders?.includes(folderId) === true,
        ...(repoKey !== undefined && { repoKey }),
        ...(left !== undefined && { worktreesLeft: left }),
    };
};

/**
 * Whether the computer's core lets another device allow the requests of a resumed chat (a start's `resumed: true`). A server over SSH too: the
 * desktop app that speaks for it holds its requests and reports its own protocol for it. Unreported is NOT capable: an older core refuses such an allow.
 */
export const isResumedAllowCapable = (device: Pick<DeviceKind, "hostProtocol">): boolean =>
    device.hostProtocol !== undefined && device.hostProtocol >= MIN_RESUMED_ALLOW_PROTOCOL;

/** Whether the computer starts an agent on a chosen model (a start's `model`), for its servers too. Unreported is NOT capable: an older build drops the key and starts on the default model. */
export const isStartModelCapable = (device: Pick<DeviceKind, "hostProtocol">): boolean =>
    device.hostProtocol !== undefined && device.hostProtocol >= MIN_START_MODEL_PROTOCOL;

/** Whether the computer opens an agent in the mode in which it asks, or not at all (a start's `asks`). Unreported is NOT capable: an older build drops the key. */
export const isAskingStartCapable = (device: Pick<DeviceKind, "hostProtocol">): boolean =>
    device.hostProtocol !== undefined && device.hostProtocol >= MIN_ASKING_START_PROTOCOL;

/** Whether the computer answers `acp_retire` and keeps the run of a worktree it makes: the desktop app itself, with a protocol that knows both. Unreported is NOT capable. */
export const isRetireCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_RETIRE_PROTOCOL;

/** Whether the computer tells another device what its coding agents use: the desktop app itself, with a protocol that knows the calls. Unreported is NOT capable. */
export const isUsageCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_USAGE_PROTOCOL;

/** Whether the computer answers the sign-in calls: the desktop app itself, with a protocol that knows them. Unreported is NOT capable. */
export const isAuthCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_AUTH_PROTOCOL;

/** Why no files ticket is signed for a folder of this device: not the desktop app itself, a build without the ticket check, or the folder's switch off. */
type FilesRefusal = "outdated" | "switched_off" | "unpaired";

/** Whether the computer is the desktop app itself, in a release that lists and reads the skills in the person's home folder. */
export const isComputerSkillsCapable = (device: DeviceKind): boolean =>
    isDesktopApp(device) && device.hostProtocol !== undefined && device.hostProtocol >= MIN_COMPUTER_SKILLS_PROTOCOL;

/**
 * Why a files ticket may not be signed for this folder of this device, or `undefined` when it may: the desktop app itself (not a server over SSH,
 * not a machine paired by code) that reported a protocol which checks a ticket AND names the folder among those whose files switch is on.
 * Unreported is NOT capable: an older build has no ticket check, so a ticket for it would be a signature nothing verifies.
 */
export const filesRefusalOf = (device: DeviceKind & Pick<Doc<"devices">, "filesFolders">, folderId: string): FilesRefusal | undefined => {
    if (!isDesktopApp(device)) {
        return "unpaired";
    }

    if (device.hostProtocol === undefined || device.hostProtocol < MIN_FILES_PROTOCOL) {
        return "outdated";
    }

    return (device.filesFolders ?? []).includes(folderId) ? undefined : "switched_off";
};

/**
 * Whether the computer takes this `acp_commit`: it knows the call and every key the input names. A build that does not know `worktreeId` would
 * drop it and commit in the shared folder; one that does not know `planToken` would commit without the check of a plan.
 */
export const canTakeCommit = (device: DeviceKind, input: Record<string, unknown>): boolean =>
    isCommitCapable(device) &&
    (!Object.hasOwn(input, "worktreeId") || isWorktreeCommitCapable(device)) &&
    (!(Object.hasOwn(input, "plan") || Object.hasOwn(input, "planToken")) || (device.hostProtocol ?? 0) >= MIN_COMMIT_PLAN_PROTOCOL);

/**
 * Whether the computer takes a `context` on `acp_send`: it reported a protocol that knows the key AND its owner switched the
 * sharing on locally. Unreported is NOT capable (the opposite of {@link isDeviceOutdated}): an older build would accept the
 * call and drop the key without a word.
 */
export const isContextCapable = (device: Pick<Doc<"devices">, "contextPush" | "hostProtocol">): boolean =>
    device.hostProtocol !== undefined && device.hostProtocol >= MIN_CONTEXT_PROTOCOL && device.contextPush === true;

/**
 * The computer refused guidance because its owner switched sharing off after the backend last heard (`context_off`): the row says so now,
 * so the next send carries none. The computer's next manifest sets it again when the switch comes back on.
 *
 * Only while the row's `manifestIssuedAt` still equals the one recorded on the refused call when it was queued (`deviceCalls.manifestIssuedAt`,
 * the computer's own signed value on both sides, never compared with our clock): a refusal that arrives late must not undo an opt-in the
 * person renewed after the call was made. The refused turn is told either way.
 */
export const clearContextPush = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, recorded: number | undefined): Promise<void> => {
    const device = await ctx.db.devices.findFirst({ where: { _id: deviceId } });

    if (device && device.manifestIssuedAt === recorded) {
        await ctx.db.patch("devices", deviceId, { contextPush: false });
    }
};

/** Whether a queued call is an `acp_send` that names a `context`: the one call whose delivery needs the computer's consent as it stands then. */
export const carriesContext = (call: Pick<Doc<"deviceCalls">, "input" | "toolName">): boolean => {
    if (call.toolName !== "acp_send" || !call.input.includes('"context"')) {
        return false;
    }

    try {
        return Object.hasOwn(JSON.parse(call.input) as object, "context");
    } catch {
        return false;
    }
};

/**
 * A call's input as anything but the computer may read it: an `acp_send` leaves its `context` (the account's own skills and rule files,
 * queued only until the call ends) out, whoever asks. `undefined` when the input of an `acp_send` cannot be read as an object, so the
 * caller omits it instead of falling back to the raw text. An `acp_answer` holds what the person typed into a question, perhaps in a chat that is locked
 * now, and this view asks for no proof: nothing of it is returned. Any other call is returned as it is.
 */
export const inputWithoutContext = (call: Pick<Doc<"deviceCalls">, "input" | "toolName">): string | undefined => {
    if (call.toolName === "acp_answer") {
        return "";
    }

    if (call.toolName !== "acp_send") {
        return call.input;
    }

    // Cleared once the call ended (`ACP_CLEARED`): nothing left to hide.
    if (call.input === "") {
        return "";
    }

    try {
        const parsed: unknown = JSON.parse(call.input);

        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return undefined;
        }

        return JSON.stringify(Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== "context")));
    } catch {
        return undefined;
    }
};

export const isDeviceOnline = (device: Pick<Doc<"devices">, "lastSeenAt">, now: number): boolean =>
    device.lastSeenAt !== undefined && now - device.lastSeenAt <= DEVICE_ONLINE_WINDOW_MS;

/**
 * Records that a device signed a request. A signed request proves its computer holds the secret and is in use, so this sets
 * `lastSeenAt` when no heartbeat or manifest has set it yet. Later requests leave it to the heartbeat, which keeps it current.
 */
export const recordFirstSignedUse = async (ctx: Pick<MutationCtx, "db">, device: Pick<Doc<"devices">, "_id" | "lastSeenAt">, now: number): Promise<void> => {
    if (device.lastSeenAt === undefined) {
        await ctx.db.patch("devices", device._id, { lastSeenAt: now });
    }
};

const ACP_TOOL_NAMES: ReadonlySet<string> = new Set(ACP_TOOLS);

/** A coding-agent call (`acp_start`, `acp_send`, `acp_cancel`, `acp_permission_answer`, `acp_set_config`, `acp_clone`), not a device tool. */
export const isAcpTool = (toolName: string): boolean => ACP_TOOL_NAMES.has(toolName);

const ACP_AUTH_TOOL_NAMES: ReadonlySet<string> = new Set(ACP_AUTH_TOOLS);

/** A sign-in call another device sends (`devices/auth.ts`): no thread, and its answer is read by `lib/auth-end.ts`, never kept as output. */
export const isAcpAuthTool = (toolName: string): boolean => ACP_AUTH_TOOL_NAMES.has(toolName);

const ACP_USAGE_TOOL_NAMES: ReadonlySet<string> = new Set(ACP_USAGE_TOOLS);

/** A call of the Diagnostics page on another device (`devices/usage.ts`): no thread, and its answer goes to `lib/usage-end.ts`, never into its output. */
export const isAcpUsageTool = (toolName: string): boolean => ACP_USAGE_TOOL_NAMES.has(toolName);

/**
 * Whether an open call uses the device's budget of chat actions. A coding-agent call has its own, and a stop of a
 * background command has none: unanswered stops must not keep the next action out.
 */
export const usesActionBudget = (call: Pick<Doc<"deviceCalls">, "toolName">): boolean => !isAcpTool(call.toolName) && call.toolName !== SHELL_JOB_STOP_TOOL;

/** How long a call may wait for its device to claim it. */
export const claimWindowMs = (toolName: string): number => (isAcpTool(toolName) ? ACP_CLAIM_WINDOW_MS : DEVICE_CLAIM_WINDOW_MS);

export const OPEN_CALL_STATUSES = ["pending", "claimed"] as const;

/** Open calls read per page by {@link countOpenCalls}. */
export const OPEN_CALL_PAGE = 50;

/**
 * How many of a device's open (`pending` or `claimed`) calls satisfy `counts`, stopping once `stopAt` is reached.
 * Read page by page and filtered after: a fixed-size first page would let a pile of one kind of call (coding-agent
 * calls that expired unclaimed) push the other kind out of the count.
 */
export const countOpenCalls = async (
    ctx: Pick<MutationCtx, "db">,
    deviceId: Id<"devices">,
    counts: (call: Doc<"deviceCalls">) => boolean,
    stopAt: number,
): Promise<number> => {
    let open = 0;

    for (const status of OPEN_CALL_STATUSES) {
        let cursor: string | undefined;

        do {
            const page = await ctx.db.deviceCalls.findMany({ cursor, limit: OPEN_CALL_PAGE, where: { deviceId, status } });

            open += page.page.filter((call) => counts(call)).length;

            if (open >= stopAt) {
                return open;
            }

            cursor = page.isDone ? undefined : (page.continueCursor ?? undefined);
        } while (cursor);
    }

    return open;
};

export const isTerminalCallStatus = (status: Doc<"deviceCalls">["status"]): boolean => status !== "pending" && status !== "claimed";

const PHASE_RANK = { prompting: 1, running: 2 } as const;

/** Progress reports only move a call forward: none → prompting → running (a rule skips the prompt). */
export const isForwardPhase = (current: Doc<"deviceCalls">["phase"], next: NonNullable<Doc<"deviceCalls">["phase"]>): boolean =>
    PHASE_RANK[next] > (current === undefined ? 0 : PHASE_RANK[current]);

/** Expires every open call of a device (revoke). A coding-agent call also loses its prompt (`acp/lib/calls.ts`). */
export const expireOpenCalls = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, reason: string): Promise<void> => {
    const now = Date.now();

    for (const status of OPEN_CALL_STATUSES) {
        const { page } = await ctx.db.deviceCalls.findMany({ limit: 50, where: { deviceId, status } });

        await Promise.all(
            page.map(
                async (call) =>
                    await ctx.db.patch("deviceCalls", call._id, {
                        completedAt: now,
                        error: reason,
                        status: "expired",
                        ...(isAcpTool(call.toolName) && { envelope: "", input: "" }),
                    }),
            ),
        );
    }
};

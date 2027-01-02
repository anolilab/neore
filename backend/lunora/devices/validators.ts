import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

/**
 * Device execution: validators shared by the
 * schema, the procedures and the chat tool proxy.
 */

export const vDevicePlatform = v.union(v.literal("macos"), v.literal("windows"), v.literal("linux"));

/**
 * How a device is reached. Unset is a desktop paired directly; `ssh` is a server a desktop speaks for (`viaDeviceId`);
 * `headless` is a machine that paired itself by code (`neore-host pair`) and holds its own secret; `extension` is the
 * browser the person is signed in with, through the Neore extension (`lib/extension.ts`).
 */
export const vDeviceTransport = v.union(v.literal("ssh"), v.literal("headless"), v.literal("extension"));

/**
 * A call's lifecycle. `pending` waits for the device to claim it, `claimed` is
 * on the device (approval prompt or running); the rest are terminal.
 */
export const vDeviceCallStatus = v.union(
    v.literal("pending"),
    v.literal("claimed"),
    v.literal("completed"),
    v.literal("failed"),
    v.literal("denied"),
    v.literal("expired"),
);

/**
 * Where a `claimed` call is on the device, as its signed progress reports say:
 * `prompting` — the local approval window is showing it; `running` — approved
 * (or allowed by a rule) and executing. Display only; the result is what counts.
 */
export const vDeviceCallPhase = v.union(v.literal("prompting"), v.literal("running"));

/** Untrusted content the model saw before a call (`lib/taint.ts`). Signed into the envelope. */
export const vDeviceTaintSource = v.union(v.literal("web"), v.literal("knowledge"), v.literal("mcp"), v.literal("device"), v.literal("files"));

export const vDeviceToolKind = v.union(v.literal("browser"), v.literal("fs"), v.literal("shell"), v.literal("mcp"), v.literal("simulator"));

/** One tool of a device's signed manifest, as stored after verification. */
export const vDeviceManifestTool = v.object({
    description: v.string(),
    /** JSON Schema of the input; always `type: "object"` (checked in `lib/manifest.ts`). */
    inputSchema: v.any(),
    kind: vDeviceToolKind,
    name: v.string(),
    readOnly: v.boolean(),
});

/**
 * One (agent, folder) pair the user approved on the computer, as its signed manifest offers it
 * (acp-agent-host.md §3): labels and opaque ids, never a path or a command line.
 */
export const vAcpOffer = v.object({
    agentKey: v.string().max(128),
    agentLabel: v.string().max(200),
    folderId: v.string().max(128),
    folderLabel: v.string().max(200),
});

/** An agent that may be started in a folder while nobody is there, and the id of that switch-on. `othersSwitchId`: of the one under it, for runs that bring what others wrote. */
export const vUnattendedSwitch = v.object({
    agentKey: v.string().max(128),
    folderId: v.string().max(128),
    othersSwitchId: v.optional(v.string().max(64)),
    switchId: v.string().max(64),
});

export type UnattendedSwitch = Infer<typeof vUnattendedSwitch>;

/** Why an agent cannot be started in a folder while nobody is there, whatever the time (`acp/lib/run-place.ts#placeRefusal`): what the person has to change first. */
export const vPlaceRefusal = v.union(
    v.literal("limited"),
    v.literal("not_approved"),
    v.literal("outdated"),
    v.literal("removed"),
    v.literal("switch_off"),
    v.literal("worktrees_off"),
);

export type PlaceRefusal = Infer<typeof vPlaceRefusal>;

/** An offer as the owner's clients see it, with what the computer reported about its folder. */
const vAcpOfferView = v.object({
    agentKey: v.string(),
    agentLabel: v.string(),
    folderId: v.string(),
    folderLabel: v.string(),
    /** As `unattendedRefusal`, of what brings text others wrote, a webhook's run: `others_off` where only the second switch is missing. */
    othersRefusal: v.optional(v.union(vPlaceRefusal, v.literal("others_off"))),
    /** Two folders with the same value are the same repository; it says nothing else (`devices.folderRepoKeys`). */
    repoKey: v.optional(v.string()),
    /** Whether the agent may be started there while nobody is at the computer. Unset where the app is too old, or is not the desktop app. */
    unattended: v.optional(v.boolean()),
    /** Whether a webhook may start it there too, by the switch under that one. Unset: the computer does not know that switch. */
    unattendedOthers: v.optional(v.boolean()),
    /** Why nothing can start it there while nobody is, as a start would be judged. Unset: it can. */
    unattendedRefusal: v.optional(vPlaceRefusal),
    /** Why several agents with one task cannot be started in this folder, each in a worktree of its own (`lib/state.ts#worktreeRefusalOf`). Unset: they can. */
    worktreeRefusal: v.optional(v.union(v.literal("outdated"), v.literal("unsupported"), v.literal("worktrees_off"))),
    /** How many more worktrees the folder takes, as the computer last reported it. Unset when it has not. */
    worktreesLeft: v.optional(v.number()),
});

/**
 * The coding agent session that used the most memory or processor when a computer raised that warning, as its row keeps
 * it: the agent's name, the chat the session belongs to and one number (MiB, or percent of all processor cores).
 */
export const vLoadAgent = v.object({ agentName: v.string(), amount: v.number(), threadId: v.id("threads") });

/**
 * The same as `listDevices` returns it, with the chat's title (unset for a chat that has none yet, and for a locked one)
 * and the reply that ran when the computer reported, while it still runs: the one a Stop may end.
 */
const vLoadAgentView = v.object({
    agentName: v.string(),
    amount: v.number(),
    isLocked: v.optional(v.literal(true)),
    streamId: v.optional(v.id("persistentStreams")),
    threadId: v.id("threads"),
    title: v.optional(v.string()),
});

/** What `listDevices` returns per device. The secret never leaves the backend. */
export const vDeviceView = v.object({
    _id: v.string(),
    acpOffers: v.optional(v.array(vAcpOfferView)),
    /** The desktop app version last reported with the manifest; unset when never reported. */
    appVersion: v.optional(v.string()),
    /** The computer's own switch for sharing account guidance with its agents, as its signed manifest reported it; unset when never reported. */
    contextPush: v.optional(v.boolean()),
    createdAt: v.number(),
    /** Whether the person's API keys may start agents on this computer and write to its chats; unset where the app is too old, or is not the desktop app. */
    keyStarts: v.optional(v.boolean()),
    lastSeenAt: v.optional(v.number()),
    /** The warnings of the computer's latest beat; unset when it raised none. Show only while the device is online and `reportedAt` is as recent. */
    load: v.optional(
        v.object({
            highCpu: v.boolean(),
            highCpuAgent: v.optional(vLoadAgentView),
            lowDisk: v.boolean(),
            lowMemory: v.boolean(),
            lowMemoryAgent: v.optional(vLoadAgentView),
            reportedAt: v.number(),
        }),
    ),
    name: v.string(),
    platform: vDevicePlatform,
    /** Unset: offered in any chat. A list: only threads of these (still existing) projects; empty: nowhere. */
    projectIds: v.optional(v.array(v.string())),
    /** How long the desktop's latest heartbeat took to come back, in ms; unset when it sent none. Show only while the device is online. Display only. */
    relayRttMs: v.optional(v.number()),
    /** The projects of `projectIds` with their titles, so a start can offer them without paging the person's project list. */
    scopeProjects: v.optional(v.array(v.object({ _id: v.string(), title: v.string() }))),
    toolNames: v.array(v.string()),
    transport: v.optional(vDeviceTransport),
    /** The computer reported a protocol older than the backend serves: it gets no calls until the app is updated. */
    updateRequired: v.boolean(),
    viaDeviceId: v.optional(v.string()),
});

/** One audit row, as `listDeviceCalls` shows it. */
export const vDeviceCallView = v.object({
    _id: v.string(),
    claimedAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    createdAt: v.number(),
    decision: v.optional(v.string()),
    deviceId: v.string(),
    deviceName: v.string(),
    error: v.optional(v.string()),
    exitCode: v.optional(v.number()),
    input: v.string(),
    output: v.optional(v.string()),
    status: vDeviceCallStatus,
    taintedBy: v.array(vDeviceTaintSource),
    threadId: v.optional(v.string()),
    toolName: v.string(),
    truncated: v.optional(v.boolean()),
});

/** One device call as the chat's tool row shows it (`getDeviceCallByToolCall`). No input, output or envelope. */
export const vDeviceCallStatusView = v.object({
    _id: v.string(),
    deviceName: v.string(),
    // The command ended, and the reply about it waits for the chat to be free.
    jobEnded: v.optional(v.boolean()),
    // Set while the call's command may still run in the background.
    jobExpiresAt: v.optional(v.number()),
    // Its end wakes the chat.
    jobWakes: v.optional(v.boolean()),
    phase: v.optional(vDeviceCallPhase),
    status: vDeviceCallStatus,
    toolName: v.string(),
});

/** One way a coding agent signs in, as its own status says (`devices/lib/auth-document.ts`): ids and names, never a command or a value. */
export const vAgentSignInMethod = v.object({
    id: v.string().max(128),
    kind: v.union(v.literal("agent"), v.literal("terminal")),
    name: v.string().max(80),
    /** Another device may start it: the computer knows the agent sends a link for it. */
    remote: v.boolean(),
});

export const vAccountState = v.union(v.literal("signed_in"), v.literal("signed_out"), v.literal("unknown"));

/**
 * What a computer's coding agent said about its account the last time another device asked (`acp_auth_status`, or a sign-in or sign-out that
 * ended): the state, how it can sign in, and when. No token, link or login is kept. `problem` is a fixed word for why the last ask failed.
 */
export const vAgentAuth = v.object({
    agentKey: v.string().max(128),
    canSignOut: v.boolean(),
    /** When the call that produced this entry was asked, not when it was answered: an answer to an earlier ask than that is older news and changes nothing. */
    checkedAt: v.number(),
    methods: v.array(vAgentSignInMethod).max(8),
    problem: v.optional(v.string().max(40)),
    state: vAccountState,
});

/** Why a computer said nothing to a Diagnostics page (`deviceUsageAnswers`): it was not reached in time, or would not or could not answer. */
export const vUsageProblem = v.union(v.literal("refused"), v.literal("unreachable"));

/** Where one sign-in attempt is (`agentSignIns`). */
export const vAttemptState = v.union(v.literal("starting"), v.literal("waiting"), v.literal("signed_in"), v.literal("failed"), v.literal("cancelled"));

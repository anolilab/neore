/**
 * A switch to or from a coding agent on a paired computer (harness-switch.md §3, slice S3).
 *
 * `chat/agent-switch.ts` routes here whenever the target is a host agent or the thread is a host-run one; the cloud
 * model switch and its summary call stay there. What differs, and why this is one mutation:
 *
 * - **The runner never changes inside a thread** (acp-agent-host.md §5.1). Host to host stays in the thread: the
 *   session it ran in ends and a new one opens in the same thread. Cloud to host and host to cloud make a NEW thread,
 *   linked to the source by a `continuation` relationship, and leave the source thread exactly as it was.
 * - **The handoff is the newest turns, verbatim.** A coding agent is sent a text and nothing else, and the signed call
 *   carries 32 KiB, so there is no summary call and no charge: only the turns that fit (`composeTailHandoff`), and a
 *   line saying how many are left out. It is stored on the divider like a cloud handoff. A host agent is sent it once,
 *   in front of its first prompt (`acp/lib/pending-handoff.ts`, used by `/hosts/send`); a cloud thread reads it from the
 *   divider, which is its first row, like any other handoff.
 * - **Consent is not created.** The target must be a pair the computer already offers (`devices.acpOffers`, written
 *   only from the signed manifest of a local approval). Rust checks the pair again on the `acp_start` it receives.
 * - **Owner only.** A coding-agent thread cannot be shared, and a fork starts something on the owner's computer, so a
 *   collaborator's write grant (enough to pick a cloud model for a send) is not enough here.
 *
 * Everything is checked before the first write, and a refused `acp_start` throws, which takes the thread, the session
 * and the divider with it.
 */
import { taintOfSession } from "./lib/session-taint";
import { resolveRetiredModelId } from "@neore/ai/models";
import { CHARACTERS_PER_TOKEN } from "@neore/ai/models";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { leafRowOf, resolvePathAgent } from "../agent/agent-switch";
import { agentKeyOf, sameAgent } from "../agent/agent-switch-logic";
import { type HostAgentRef, type SwitchAgentRef, vSwitchAgentRef } from "../agent/agent-switch-validators";
import { composeHandoff, composeTailHandoff, handoffLimitsFor, HandoffTooLargeError, HANDOFF_REFUSED_TOO_LARGE, jsonBytes } from "../agent/handoff";
import { collectHandoffSource, findDividerEntering, findDividerLeaving } from "../agent/handoff-source";
import { renderCarriedWork, renderWorkState, workStateOfPath } from "../agent/work-state";
import { getMaxMessage } from "../agent/messages";
import { insertAgentSwitchRow, insertContextResetRow, insertThread, insertThreadRelationship, patchAgentSwitchRow, patchThread } from "../agent/table-writes";
import { resetForTip } from "../agent/context-reset";
import { CONTEXT_CLEAR_CONFLICT, CONTEXT_CLEAR_ORGANIZATION } from "../agent/context-reset-shape";
import { inheritPasscodeHandler } from "../agent/thread-lock";
import { requireThreadPermission } from "../agent/thread-read-access";
import { HOST_HANDOFF_TAINT, threadPathTaint } from "../agent/thread-summary-taint";
import { getUser } from "../auth/lib/better-auth-queries";
import {
    AGENT_SWITCH_CLAIM_TTL_MS,
    AGENT_SWITCH_HOST_OFFLINE,
    AGENT_SWITCH_KEY_CODEX,
    AGENT_SWITCH_NOT_OFFERED,
    AGENT_SWITCH_UNSUPPORTED,
    claimKeyOf,
    hasFixedAgent,
    refuse,
    type SwitchArgs,
    type SwitchResult,
    vSwitchTarget,
} from "../chat/agent-switch";
import { AGENT_SWITCH_STREAMING, assertNotStreaming, assertReplyStarted } from "../chat/lib/reply-gate";
import { getModelContextWindow } from "../chat/lib/auto-continue";
import { assertPaidModel, requireEnabledModel } from "../chat/lib/enabled-model";
import { modeInheritedFrom } from "../chat/tool-permissions";
import { loadEligibleThread } from "../devices/internal";
import { isDeviceInScope, resolveThreadProject } from "../devices/lib/scope";
import { isDeviceOnline, isResumedAllowCapable } from "../devices/lib/state";
import { type DeviceTaintSource, mergeTaint } from "../devices/lib/taint";
import { claimedAtOf, claimOnce, hasClaim } from "../lib/claim-once";
import { checkRateLimit } from "../lib/rate-limiter";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import type { HandoffWork } from "./lib/handoff-work";
import { settlePendingHandoffs, switchClickOf } from "./lib/handoff-work";
import { isHostRunThread } from "./lib/host-thread";
import { holdsKeyPrompt, isNewToCodex } from "./lib/codex-keys";
import { NO_KEYS_FOR_CODEX, type TurnOrigin } from "./lib/origin";
import { hostOrganizationOf, hostOrganizationRefusal, hostOrganizationRefusalCode } from "./lib/organization-cap";
import { HOST_HANDOFF_MAX_BYTES, pendingHandoffOf } from "./lib/pending-handoff";
import { isLastPromptUnreceived } from "./lib/unreceived-prompt";
import { savedSessionFor } from "./lib/reattach";
import { givenUpError, isGivenUpNow } from "./lib/retire-marker";
import { STOPPED_NOTICES } from "./lib/stopped-notice";
import { cancelLimitContinue } from "./lib/limit-continue";
import { endSessionRow, sessionOfThread } from "./lib/sessions";
import type { AcpCallResult } from "../devices/lib/acp-call";
import { offerOf, startFailureMessage, webSessionId } from "./lib/start";
import { activeMove, moveHandoffOf, movingError } from "./lib/move-marker";
import { openHostSessionOrNone } from "./lib/start-session";
import type { WorktreeAsk } from "./lib/worktree";
import type { StoppedBy } from "./validators";
import { worktreeOptionFor } from "./lib/worktree-option";
import { readableProject } from "../projects/functions";
import { liveHostStream } from "./lib/waiting-requests";
import { moveWorkCheckpoint, workStateOfSession } from "./lib/work-checkpoint";
import { isWorkerThread } from "../sub-agents/worker-thread";

type Device = Doc<"devices">;
type Offer = NonNullable<Device["acpOffers"]>[number];
type Session = Doc<"acpSessions">;

type ResolvedTarget = { device: Device; kind: "host"; offer: Offer } | { kind: "model"; model: string };

const hostRefOf = (hostId: string, offer: Pick<Offer, "agentKey" | "agentLabel" | "folderId" | "folderLabel">): HostAgentRef => {
    return {
        agentKey: offer.agentKey,
        agentLabel: offer.agentLabel,
        folderId: offer.folderId,
        folderLabel: offer.folderLabel,
        hostId,
        kind: "host",
    };
};

const sessionRefOf = (session: Session): HostAgentRef => hostRefOf(session.deviceId as string, session);

/** The title a thread that takes over on a computer gets: the agent and the folder, never a path. */
const hostTitle = (offer: Offer): string => `${offer.agentLabel} · ${offer.folderLabel}`.slice(0, MAX_LENGTH.short);

/**
 * The target, resolved. A host pair must be in the offer list of one of the caller's own paired, online computers;
 * a model must be one a send may use now. Throws a coded refusal otherwise, before anything is written.
 */
const resolveTarget = async (ctx: MutationCtx, args: SwitchArgs, thread: Doc<"threads">, now: number): Promise<ResolvedTarget> => {
    const { target } = args;

    if (target.kind === "model") {
        const definition = requireEnabledModel(target.model, { mode: "text" }, "chat");

        await assertPaidModel(ctx, args.userId, definition);

        return { kind: "model", model: definition.id };
    }

    // From the primary: the device's pairing and project scope decide the switch, and a replica can still show them as they were.
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: target.hostId, userId: args.userId } });
    const offer = offerOf(device, target.agentKey, target.folderId);

    if (!device?.encryptedSecret || device.revokedAt !== undefined || !offer) {
        return refuse(AGENT_SWITCH_NOT_OFFERED, "That agent is not approved for that folder on this computer. Approve it in the desktop app first.");
    }

    if (!isDeviceOnline(device, now)) {
        return refuse(AGENT_SWITCH_HOST_OFFLINE, "That computer is not online.");
    }

    // A computer limited to some projects takes only those projects' chats, the rule the device tools follow: the
    // handoff carries this chat to it.
    if (!isDeviceInScope(device, await resolveThreadProject(ctx, thread, args.userId, [device]))) {
        return refuse(
            AGENT_SWITCH_NOT_OFFERED,
            "That computer is not allowed in this conversation's project. Change which projects it may be used in, in its settings.",
        );
    }

    return { device, kind: "host", offer };
};

/** The agent a thread's turns run on now, for a divider's `from`: a host thread's newest session, a cloud thread's path. */
const currentAgent = async (ctx: MutationCtx, thread: Doc<"threads">, leaf: Doc<"messages">): Promise<{ agent: SwitchAgentRef; session?: Session } | null> => {
    if (!isHostRunThread(thread)) {
        const model = await resolvePathAgent(ctx, thread, leaf);

        return model && { agent: model };
    }

    const session = await sessionOfThread(ctx, thread._id);

    return session && { agent: sessionRefOf(session), session };
};

/** A handoff's text, `""` for none, and whether what it is made of holds what an API key wrote (`handoff-source.ts#HandoffSource`). */
interface Told {
    originPrompted: boolean;
    text: string;
}

const NOTHING_TOLD: Told = { originPrompted: false, text: "" };

/** The handoff of a conversation too large to hand over, for a switch that does not need one unless its load fails: no turns, and the note saying so. */
const OMITTED_HANDOFF = composeHandoff({ kind: "portable", omittedTurns: 0, tail: [] });

/**
 * The work-state section of a handoff, or `undefined`: what the last turn of a host-run thread's `session` left
 * (`lib/work-checkpoint.ts`), else a cloud thread's task list. A replay that did not reach the top gives none and is logged
 * as such.
 */
const workStateFor = async (
    ctx: MutationCtx,
    args: { leaf: Doc<"messages">; session: Session | undefined; target: ResolvedTarget; thread: Doc<"threads"> },
): Promise<string | undefined> => {
    const { leaf, session, target, thread } = args;
    const { incomplete, state } = isHostRunThread(thread)
        ? { incomplete: false, state: session && (await workStateOfSession(ctx, thread, session, leaf)) }
        : await workStateOfPath(ctx, thread._id, leaf);
    const workState = renderWorkState(state, target.kind === "host" ? "host" : "cloud");

    ctx.log.event("acp.agent_switch_work_state", { incomplete, shown: workState !== undefined, threadId: thread._id });

    return workState;
};

/** What the agent that starts in the worktree of a handoff is told of the work in it. */
const carriedLineOf = (work: HandoffWork): string =>
    renderCarriedWork({ branch: work.branch, commitsAhead: work.commitsAhead ?? 0, fileCount: work.fileCount ?? 0 });

/**
 * The newest turns of the thread as the handoff text of a switch to `target`; empty when the thread has no turn with text. `originPrompted`: it is made of a
 * conversation that holds what an API key wrote.
 * A switch that reattaches the agent's own session (`lenient`) stores it only for the load that fails, so one too large to
 * hand over does not refuse a switch that does not need it: the stored fallback is then a frame that says the earlier
 * turns are not included, which is still a handoff the first prompt carries if the load fails.
 */
const handoffFor = async (
    ctx: MutationCtx,
    thread: Doc<"threads">,
    leaf: Doc<"messages">,
    target: ResolvedTarget,
    options: { lenient?: boolean; /** Bytes of the budget another part of the handoff takes. */ reserved?: number; session?: Session } = {},
): Promise<Told> => {
    const source = await collectHandoffSource(ctx, thread._id, leaf);

    // Every way here hands the conversation over, so the key's words would reach an agent that had none of them.
    if (target.kind === "host" && isNewToCodex(target.offer, options.session) && (await holdsKeyPrompt(ctx, thread._id, source))) {
        return refuse(
            AGENT_SWITCH_KEY_CODEX,
            `This chat may hold a message an API key sent, so it cannot go to Codex. ${NO_KEYS_FOR_CODEX} Or start a new chat with Codex.`,
        );
    }

    const tell = (text: string): Told => {
        return { originPrompted: source.originPrompted, text };
    };

    // The chat may have been shared and no longer is: text a former collaborator wrote must not reach the computer.
    if (target.kind === "host" && source.authorIds.some((authorId) => authorId !== thread.userId)) {
        return refuse(AGENT_SWITCH_UNSUPPORTED, "This chat holds messages someone else wrote, so it cannot be handed to a computer");
    }

    // A cloud thread is sent its handoff as a message of its own, with the room a cloud handoff has anywhere; a computer is
    // sent it in front of the prompt, inside the signed call.
    const maxBytes =
        target.kind === "host"
            ? HOST_HANDOFF_MAX_BYTES - (options.reserved ?? 0)
            : handoffLimitsFor(getModelContextWindow(target.model)).budgetTokens * CHARACTERS_PER_TOKEN;

    if (source.turns.length === 0) {
        // A thread that took over and has said nothing since holds the conversation only in its own handoff: pass that on.
        const carried = (await pendingHandoffOf(ctx, thread)) ?? "";

        if (jsonBytes(carried) <= maxBytes) {
            return tell(carried);
        }

        return options.lenient
            ? tell(OMITTED_HANDOFF)
            : refuse(HANDOFF_REFUSED_TOO_LARGE, "The conversation handed over is too long to hand on again. Send a message first.");
    }

    const workState = await workStateFor(ctx, { leaf, session: options.session, target, thread });

    try {
        const told = composeTailHandoff(source.turns, maxBytes, source.omittedEarlier, "portable", workState);

        if (source.opening === undefined) {
            return tell(told);
        }

        // A chat that took over from another holds what came before only in its first divider. It goes along when it fits beside the turns said here, which
        // come first; when it does not, the new agent is told that earlier turns are missing.
        const whole = `${source.opening}\n\n${told}`;

        return tell(jsonBytes(whole) <= maxBytes ? whole : composeTailHandoff(source.turns, maxBytes, true, "portable", workState));
    } catch (error) {
        if (error instanceof HandoffTooLargeError) {
            return options.lenient ? tell(OMITTED_HANDOFF) : refuse(error.code, error.message);
        }

        throw error;
    }
};

/** What a switch back to an agent with a saved session asks the computer to reattach, and what that session has missed. */
interface NativePlan {
    /** The turns since the agent left, as a delta handoff; empty when no other agent ran in between. */
    catchUp: string;
    nativeSessionId: string;
    /** They hold what an API key wrote. */
    originPrompted: boolean;
    /** The row of the session that is loaded again. */
    savedId: Id<"acpSessions">;
}

/**
 * Whether the agent's last stay in the thread, ending at `lastSeen`, began with nothing it had still to be sent. A handoff
 * (or a catch-up) rides in the agent's first prompt, so a stay that opened with one and was never sent it by the app
 * has none of that conversation in its saved session, and reattaching it would leave it blind. A turn alone does not
 * show it was sent: a prompt typed in the computer's own window is a turn that carried none, so the session records
 * when a prompt of the app carried it (`handoffSentAt`). The stay's session is the newest of the agent's own that opened
 * with its divider (a session is started just before the divider that asked for it), as the stay went on: a stay whose first start failed and was
 * reopened has the reopened session as its own, which is why the lookup is bounded by the last row the agent saw (`lastSeen`) and not by the divider.
 */
const receivedItsHandoff = async (
    ctx: MutationCtx,
    args: { agent: SwitchAgentRef; lastSeen: Doc<"messages">; sessions: ReadonlyArray<Session>; threadId: Id<"threads"> },
) => {
    const { agent, lastSeen, sessions, threadId } = args;
    const { divider: arrival, exhausted } = await findDividerEntering(ctx, threadId, lastSeen, agentKeyOf(agent));

    if (!arrival) {
        // Only a complete search shows it opened the thread itself, with nothing due. A search that gave up at its
        // bound may have missed the divider that owed it a handoff, so the safe answer is the fresh session.
        return !exhausted;
    }

    const due = arrival.part.mode === "native" ? arrival.part.catchUp : arrival.part.handoff;

    if (!due) {
        return true;
    }

    const stay = sessions.find(
        (session) =>
            agent.kind === "host" &&
            session.deviceId === agent.hostId &&
            session.agentKey === agent.agentKey &&
            session.folderId === agent.folderId &&
            session._creationTime <= lastSeen._creationTime,
    );

    return stay?.handoffSentAt !== undefined;
};

/**
 * Whether the saved session of the agent's last stay, ending at `lastSeen`, holds the whole conversation up to there: its last prompt reached it, and so did
 * whatever it was handed when it came in.
 */
const sawEverythingUpTo = async (ctx: MutationCtx, args: Parameters<typeof receivedItsHandoff>[1]): Promise<boolean> =>
    !(await isLastPromptUnreceived(ctx, args.threadId, args.lastSeen)) && (await receivedItsHandoff(ctx, args));

/**
 * The reattach of a host-to-host switch (harness switch S4): the same agent, folder and computer as an earlier session of this
 * thread that can load itself again. That session has seen the thread up to where the agent left and nothing after, so
 * whatever another agent did since goes with the first prompt as a delta. Nothing to reattach to, or what it missed
 * cannot be told (the divider it left through is gone, or the turns do not fit), is `undefined`: the switch hands the
 * whole conversation over instead.
 */
const nativePlanFor = async (
    ctx: MutationCtx,
    args: { current: { agent: SwitchAgentRef; session?: Session }; leaf: Doc<"messages">; target: ResolvedTarget; thread: Doc<"threads">; to: SwitchAgentRef },
): Promise<NativePlan | undefined> => {
    const { current, leaf, target, thread, to } = args;

    if (target.kind !== "host" || !isHostRunThread(thread)) {
        return undefined;
    }

    const { page: earlier } = await ctx.db.acpSessions.findMany({ orderBy: [{ _creationTime: "desc" }], where: { threadId: thread._id } });
    const saved = savedSessionFor(earlier, { agentKey: target.offer.agentKey, deviceId: target.device._id, folderId: target.offer.folderId });

    if (saved?.nativeSessionId === undefined) {
        return undefined;
    }

    // A session from before a context reset (`/clear`) holds the turns that were cleared: loading it would bring them back,
    // so the switch hands over what follows the reset instead.
    const reset = await resetForTip(ctx, thread, leaf);

    if (reset && saved._creationTime < reset._creationTime) {
        return undefined;
    }

    // The agent's session just ended, with nobody else having run since: there is nothing it was away for.
    if (sameAgent(current.agent, to)) {
        return (await sawEverythingUpTo(ctx, { agent: to, lastSeen: leaf, sessions: earlier, threadId: thread._id }))
            ? { catchUp: "", nativeSessionId: saved.nativeSessionId, originPrompted: false, savedId: saved._id }
            : undefined;
    }

    const departure = await findDividerLeaving(ctx, thread._id, leaf, agentKeyOf(to));

    if (!departure) {
        return undefined;
    }

    const lastSeenId = ctx.db.normalizeId("messages", departure.part.startMessageId);
    const lastSeen = lastSeenId ? await ctx.db.get("messages", lastSeenId) : null;

    if (!lastSeen || !(await sawEverythingUpTo(ctx, { agent: to, lastSeen, sessions: earlier, threadId: thread._id }))) {
        return undefined;
    }

    const missed = await collectHandoffSource(ctx, thread._id, leaf, { stopAtId: departure.part.startMessageId });

    if (missed.turns.length === 0) {
        return { catchUp: "", nativeSessionId: saved.nativeSessionId, originPrompted: missed.originPrompted, savedId: saved._id };
    }

    // What the agent being left had done and had open: the one that comes back saw none of it.
    const workState = await workStateFor(ctx, { leaf, session: current.session, target, thread });

    try {
        return {
            catchUp: composeTailHandoff(missed.turns, HOST_HANDOFF_MAX_BYTES, missed.omittedEarlier, "delta", workState),
            nativeSessionId: saved.nativeSessionId,
            originPrompted: missed.originPrompted,
            savedId: saved._id,
        };
    } catch (error) {
        if (error instanceof HandoffTooLargeError) {
            return undefined;
        }

        throw error;
    }
};

/**
 * Inserts the first row of a thread that takes over from another: a `portable` divider holding the handoff. It follows
 * no row of its own thread, so it names itself as the row it follows (written once the row has an id).
 */
const insertFirstDivider = async (
    ctx: MutationCtx,
    args: { forkId: Id<"threads">; from: SwitchAgentRef; handoff: Told; to: SwitchAgentRef; userId: string },
): Promise<Id<"messages">> => {
    const { from, handoff, to } = args;
    const part = {
        from,
        mode: "portable" as const,
        to,
        ...(handoff.text && { handoff: handoff.text }),
        ...(handoff.originPrompted && { originPrompted: true as const }),
    };
    const messageId = await insertAgentSwitchRow(ctx.db, { order: 0, part: { ...part, startMessageId: "first" }, threadId: args.forkId, userId: args.userId });

    await patchAgentSwitchRow(ctx.db, messageId, { ...part, startMessageId: messageId });

    return messageId;
};

/** Continuation relationships read per page when a repeated click looks for its thread, and the pages it may read. */
const CLICK_LOOKUP_PAGE = 50;
const CLICK_LOOKUP_PAGES = 20;

/** The thread a repeated click already made, for a switch that forks. */
const forkOfEarlierClick = async (
    ctx: MutationCtx,
    args: { claimedAt: number; clientId: string; target: SwitchArgs["target"]; thread: Doc<"threads">; userId: string },
): Promise<string | undefined> => {
    if (args.target.kind === "host") {
        const hostSessionId = await webSessionId(args.userId, args.clientId, { kind: "switch", threadId: args.thread._id });
        const first = await ctx.db.acpSessions.findFirst({ where: { deviceId: args.target.hostId, hostSessionId } });

        return first?.threadId as string | undefined;
    }

    // The claim is taken last, in the transaction that made the thread: the newest child at or before it is this click's,
    // however many later switches from the same thread sit in front of it.
    let cursor: string | undefined;

    for (let pages = 0; pages < CLICK_LOOKUP_PAGES; pages += 1) {
        const { continueCursor, isDone, page } = await ctx.db.threadRelationships.findMany({
            cursor,
            limit: CLICK_LOOKUP_PAGE,
            orderBy: [{ _creationTime: "desc" }],
            where: { branchType: "continuation", parentThreadId: args.thread._id },
        });
        const hit = page.find((relationship) => relationship._creationTime <= args.claimedAt);

        if (hit) {
            return hit.threadId as string;
        }

        if (isDone) {
            return undefined;
        }

        cursor = continueCursor ?? undefined;
    }

    return undefined;
};

/** What a repeated click answers: nothing more happened. */
const ALREADY = (agent: SwitchAgentRef, forkedThreadId?: string): SwitchResult => {
    return { agent, coldStartCostly: false, messageId: null, switched: false, ...(forkedThreadId !== undefined && { forkedThreadId }) };
};

/**
 * What a repeated click answers: nothing more happened. A switch that forked is answered with the thread it made and the
 * agent that thread runs, read back from the thread itself, so a computer that has since gone offline, or lost the offer,
 * does not turn a retry into a refusal. A click id reused for another agent is refused rather than answered with the
 * first one's thread.
 */
const answerRepeatedClick = async (
    ctx: MutationCtx,
    args: {
        claimedAt: number;
        clientId: string;
        current: SwitchAgentRef;
        forks: boolean;
        target: SwitchArgs["target"];
        thread: Doc<"threads">;
        userId: string;
    },
): Promise<SwitchResult> => {
    const forkedThreadId = args.forks ? await forkOfEarlierClick(ctx, args) : undefined;

    if (forkedThreadId === undefined) {
        return ALREADY(args.current);
    }

    const forkId = ctx.db.normalizeId("threads", forkedThreadId);
    const session = args.target.kind === "host" && forkId ? await sessionOfThread(ctx, forkId) : null;
    const fork = forkId ? await ctx.db.threads.findFirst({ where: { _id: forkId } }) : null;

    if (args.target.kind === "model") {
        const recorded = fork?.activeAgent?.model;

        // The fork holds the model that runs: a removed model's id in the click is that model, so a retry is no other agent.
        if (recorded === undefined || resolveRetiredModelId(recorded) !== resolveRetiredModelId(args.target.model)) {
            return refuse(AGENT_SWITCH_UNSUPPORTED, "That switch was already made for a different agent");
        }

        return ALREADY({ kind: "model", model: recorded }, forkedThreadId);
    }

    if (!session || session.agentKey !== args.target.agentKey || session.folderId !== args.target.folderId || session.deviceId !== args.target.hostId) {
        return refuse(AGENT_SWITCH_UNSUPPORTED, "That switch was already made for a different agent");
    }

    return ALREADY(sessionRefOf(session), forkedThreadId);
};

export interface HostSwitchArgs extends SwitchArgs {
    /** The caller's verified active organization, unset in the personal space. */
    organizationId?: string;
    unlockProof?: string;
}

/** `commitHostSwitch`'s body, with the caller passed in so the harness can drive it. */
export const commitHostSwitchHandler = async (ctx: MutationCtx, args: HostSwitchArgs): Promise<SwitchResult> => {
    const { now } = ctx;
    const { thread } = await requireThreadPermission(ctx, args.threadId, args.userId, "write", args.unlockProof);

    if (thread.userId !== args.userId) {
        return refuse(AGENT_SWITCH_UNSUPPORTED, "Only the owner of a chat can hand it to or from a coding agent");
    }

    // Guests have no computers, and are pinned to the free model whatever a send names.
    const caller = await getUser(ctx, args.userId);

    if (caller?.isAnonymous === true) {
        return refuse(AGENT_SWITCH_UNSUPPORTED, "Guests run on the free model");
    }

    // A worker's chat belongs to its lead, which names the computer it runs on: a switch would leave the worker pointing at the old one.
    if (await isWorkerThread(ctx, thread._id)) {
        return refuse(AGENT_SWITCH_UNSUPPORTED, "A worker's chat takes its messages from its lead");
    }

    const fromHost = isHostRunThread(thread);

    if (!fromHost && (hasFixedAgent(thread) || args.target.kind === "model")) {
        // A cloud model on a cloud thread is the model switch's (`chat/agent-switch.ts`).
        return refuse(AGENT_SWITCH_UNSUPPORTED, hasFixedAgent(thread) ? "This chat runs on a fixed agent" : "Not a coding-agent switch");
    }

    // What reaches a computer is run there as the user, so the chat must be one nobody else's text is in: the rule a device
    // tool call is held to (`devices/internal.ts`), not copied.
    if (args.target.kind === "host" && !(await loadEligibleThread(ctx, thread._id, args.userId))) {
        return refuse(AGENT_SWITCH_UNSUPPORTED, "A shared, public or group chat cannot be handed to a computer");
    }

    const leaf = await leafRowOf(ctx, thread);
    const current = leaf ? await currentAgent(ctx, thread, leaf) : null;

    if (!leaf || !current) {
        return refuse(AGENT_SWITCH_UNSUPPORTED, "There is nothing to switch from yet");
    }

    const claimKey = claimKeyOf(args);
    const claimedAt = await claimedAtOf(ctx, "switch", claimKey);
    // Across the runner, as opposed to host to host, which stays in the thread.
    const toHost = args.target.kind === "host";
    const forks = fromHost !== toHost;

    // A switch across the runner copies the newest turns into a new, permanent thread, which a temporary chat's expiry
    // would never reach.
    if (forks && thread.isTemporary === true) {
        return refuse(AGENT_SWITCH_UNSUPPORTED, "A temporary chat cannot be handed between a model and a computer");
    }

    // A click already answered: the same answer, not a second thread. Before the target is looked up, which needs the
    // computer to be online and to still offer the pair.
    if (claimedAt !== null) {
        return await answerRepeatedClick(ctx, {
            claimedAt,
            clientId: args.clientId,
            current: current.agent,
            forks,
            target: args.target,
            thread,
            userId: args.userId,
        });
    }

    // A switch to a coding agent starts one on a computer: the organization that caps the chat must allow that.
    const refused = toHost ? await hostOrganizationRefusal(ctx, hostOrganizationOf(thread, args.organizationId), args.userId) : null;

    if (refused) {
        throw new LunoraError("FORBIDDEN", refused);
    }

    // Its folder is being removed, since another chat of its message was kept.
    if (fromHost && isGivenUpNow(current.session, now)) {
        throw givenUpError();
    }

    const target = await resolveTarget(ctx, args, thread, now);
    const to: SwitchAgentRef = target.kind === "host" ? hostRefOf(target.device._id as string, target.offer) : { kind: "model", model: target.model };

    if (fromHost) {
        // A move into a worktree is under way: its own switch is the one that ends this session.
        if (activeMove(current.session, now) !== undefined) {
            throw movingError();
        }

        if (await liveHostStream(ctx, thread._id)) {
            throw new LunoraError("CONFLICT", "Wait for the reply to finish, or stop it, before switching", { data: { code: AGENT_SWITCH_STREAMING } });
        }

        // A session still opening, or a turn the computer has not reported back, is not a place to leave from.
        if (current.session?.status === "starting" || current.session?.status === "busy") {
            throw new LunoraError("CONFLICT", "Wait for the agent to be ready before switching", { data: { code: AGENT_SWITCH_STREAMING } });
        }
    } else {
        await assertNotStreaming(ctx, thread);
        await assertReplyStarted(ctx, thread, leaf);
    }

    // The same agent in the same folder on the same computer, while its session is alive: nothing to switch.
    if (target.kind === "host" && fromHost && current.session?.status !== "ended" && sameAgent(current.agent, to)) {
        await claimOnce(ctx, "switch", claimKey, AGENT_SWITCH_CLAIM_TTL_MS, args.userId);

        return ALREADY(current.agent);
    }

    // Both ways of reaching a computer start something on it: a host target and a thread that takes over from one draw on
    // the same budget a direct start does (`hosts/start`, one limit for both plans).
    if (target.kind === "host") {
        const limited = await checkRateLimit(ctx, "hosts/start:free", { key: args.userId });

        if (!limited.ok) {
            throw new LunoraError("TOO_MANY_REQUESTS", "Too many coding agents were started in a short while. Try again in a minute.");
        }
    }

    // A switch to a cloud model leaves this chat, and whatever it still waits for, as it is.
    const pending =
        target.kind === "host"
            ? await settlePendingHandoffs(ctx, {
                  deviceId: target.device._id,
                  folderId: target.offer.folderId,
                  now,
                  threadId: thread._id,
                  worktreeId: current.session?.worktreeId,
              })
            : undefined;
    const line = pending === undefined ? "" : carriedLineOf(pending);
    const native = await nativePlanFor(ctx, { current, leaf, target, thread, to });
    const told = await handoffFor(ctx, thread, leaf, target, { lenient: native !== undefined, reserved: jsonBytes(`${line}\n\n`), session: current.session });
    // A chat with nothing said since passes on the handoff of its last divider, which holds the line already.
    const handoff = { ...told, text: told.text.includes(line) ? told.text : `${line}\n\n${told.text}`.trim() };
    const taintedBy = target.kind === "host" ? await takeoverTaint(ctx, { current, fromHost, leaf, thread }) : [];
    const result = await writeSwitch(ctx, {
        clientId: args.clientId,
        current,
        handoff,
        leaf,
        native,
        now,
        origin: undefined,
        taintedBy,
        target,
        thread,
        to,
        userId: args.userId,
    });

    if (!(await claimOnce(ctx, "switch", claimKey, AGENT_SWITCH_CLAIM_TTL_MS, args.userId))) {
        // Another click took it between the check and here: this transaction's writes go with the throw.
        throw new LunoraError("CONFLICT", "This switch was already made", { data: { code: AGENT_SWITCH_STREAMING } });
    }

    ctx.log.event("acp.agent_switch", { forked: result.forkedThreadId !== undefined, from: current.agent.kind, to: to.kind });

    return result;
};

/**
 * What the agent that takes over has been handed that came from outside: it can run commands on the computer, so every
 * prompt it is sent is signed with it (`/hosts/send`). From a cloud thread that is what the thread read; from another
 * agent it is what that agent carried plus the pages and files it read on the computer, which are in none of this
 * thread's rows (as `HOST_HANDOFF_TAINT` says for the way back).
 */
const takeoverTaint = async (
    ctx: MutationCtx,
    args: { current: { session?: Session }; fromHost: boolean; leaf: Doc<"messages">; thread: Doc<"threads"> },
): Promise<DeviceTaintSource[]> =>
    args.fromHost
        ? mergeTaint(args.current.session && taintOfSession(args.current.session), HOST_HANDOFF_TAINT)
        : await threadPathTaint(ctx, args.thread._id, args.leaf);

export interface WriteArgs {
    clientId: string;
    current: { agent: SwitchAgentRef; session?: Session };
    handoff: Told;
    /** The row the switch follows; none for a chat with no message yet, which only a move (host to host) may switch. */
    leaf: Doc<"messages"> | null;
    /** Host to host only: the divider is the note of a move into a worktree (`acp/move.ts`), with the branch the computer made and how many files it copied. */
    move?: { branch: string; copied: number };
    native: NativePlan | undefined;
    now: number;
    /** Host to host only: the API key whose message brought the chat back, if one did. */
    origin: TurnOrigin | undefined;
    /** With `native`: Neore resumes its own session ({@link resumesOwnSession}). */
    resumed?: boolean;
    /** Host to host only: the switch reopens a session the app's stop ended, for this reason, which the agent's first prompt begins with. */
    stoppedBy?: StoppedBy;
    taintedBy: DeviceTaintSource[];
    target: ResolvedTarget;
    thread: Doc<"threads">;
    to: SwitchAgentRef;
    userId: string;
    /** Host to host only: the new session asks for a worktree, with the id and branch the caller names or as any ask (`lib/worktree.ts#WorktreeAsk`). Only a move passes it. */
    worktree?: WorktreeAsk;
}

/**
 * The refusal of a start the computer cannot take (a full budget of its calls, an offline or outdated computer, an agent it no longer offers). A class of its
 * own so that a caller which can go on without the start (`acp/move.ts#runMoveSwitch`) catches this and nothing else.
 */
export class HostStartRefused extends LunoraError {
    public constructor(public readonly refusal: Extract<AcpCallResult, { error: string }>["error"]) {
        super("BAD_REQUEST", startFailureMessage(refusal));
    }
}

/**
 * Throws the refusal an `acp_start` the computer cannot take is, so the transaction's writes are rolled back. A caller that catches it and goes on finds no
 * session row of the refused start.
 */
const startOn = async (
    ctx: MutationCtx,
    args: {
        clientId: string;
        device: Device;
        nativeSessionId?: string;
        now: number;
        offer: Offer;
        /** The API key whose message brought the chat back, if one did (`lib/session-resume.ts`). */
        origin: TurnOrigin | undefined;
        /** What the session is handed holds what an API key wrote. */
        originPrompted: boolean;
        resumed?: boolean;
        /** The thread the click was made on, which keys the session id; the session itself opens in `threadId`. */
        sourceThreadId: Id<"threads">;
        taintedBy: DeviceTaintSource[];
        threadId: Id<"threads">;
        userId: string;
        /** The new thread asks for a worktree of its own (the project's option, for a thread that takes over from a cloud one). */
        worktree?: WorktreeAsk;
    },
) => {
    const hostSessionId = await webSessionId(args.userId, args.clientId, { kind: "switch", threadId: args.sourceThreadId });

    // The claim that made a click one switch outlives it by minutes only, and the same click id gives the same session id: a
    // session already on this computer under it is the click's earlier one, and a second row would share its (device, id) pair.
    if (await ctx.db.acpSessions.findFirst({ where: { deviceId: args.device._id, hostSessionId } })) {
        throw new LunoraError("CONFLICT", "That switch was already made. Reload the chat and switch again.");
    }

    const call = await openHostSessionOrNone(
        ctx,
        {
            device: args.device,
            hostSessionId,
            origin: args.origin,
            originPrompted: args.originPrompted,
            ...(args.nativeSessionId !== undefined && { nativeSessionId: args.nativeSessionId }),
            offer: args.offer,
            ...(args.resumed === true && { resumed: true }),
            taintedBy: args.taintedBy,
            threadId: args.threadId,
            userId: args.userId,
            ...(args.worktree !== undefined && { worktree: args.worktree }),
        },
        args.now,
    );

    if ("error" in call) {
        throw new HostStartRefused(call.error);
    }
};

/** Writes a switch whose checks were all made: the session row and its signed start, the divider, and the thread's agent. Exported for the callers that make their own checks. */
export const writeSwitch = async (ctx: MutationCtx, args: WriteArgs): Promise<SwitchResult> => {
    const { current, handoff, leaf, native, now, taintedBy, target, thread, to, userId } = args;
    const originPrompted = handoff.originPrompted || native?.originPrompted === true;

    // Host to host: the thread and its runner stay; the session it ran in ends and the next one opens in it.
    if (target.kind === "host" && isHostRunThread(thread)) {
        // The agent reattaches to its own session (`native`); the portable handoff is stored all the same, for the load that fails.
        const part = {
            ...(native?.catchUp && { catchUp: native.catchUp }),
            from: current.agent,
            ...(originPrompted && { originPrompted: true as const }),
            mode: native ? ("native" as const) : ("portable" as const),
            ...(args.move !== undefined && { move: { branch: args.move.branch, copied: args.move.copied, outcome: "moved" as const } }),
            startMessageId: leaf?._id ?? "first",
            ...(args.stoppedBy !== undefined && { stoppedBy: args.stoppedBy }),
            to,
            ...(handoff.text && { handoff: handoff.text }),
        };

        await startOn(ctx, {
            clientId: args.clientId,
            device: target.device,
            origin: args.origin,
            originPrompted,
            ...(native && { nativeSessionId: native.nativeSessionId }),
            now,
            offer: target.offer,
            ...(args.resumed === true && { resumed: true }),
            sourceThreadId: thread._id,
            taintedBy,
            threadId: thread._id,
            userId,
            ...(args.worktree !== undefined && { worktree: args.worktree }),
        });

        if (leaf) {
            await moveWorkCheckpoint(ctx, { from: current.session, leaf, thread });
        }

        if (current.session && current.session.status !== "ended") {
            await endSessionRow(ctx, current.session, now);
        }

        // Only now, once the computer took the start: a refused one leaves the chat, and a wish to continue it, as they were.
        await cancelLimitContinue(ctx, current.session);

        const last = await getMaxMessage(ctx, thread._id);
        const messageId = await insertAgentSwitchRow(ctx.db, {
            order: (last?.order ?? -1) + 1,
            ...(thread.activeLeafMessageId && leaf && { parentMessageId: leaf._id }),
            part,
            threadId: thread._id,
            userId,
        });

        // A chat with no message yet: the divider is its first row, and names itself as the row it follows.
        if (!leaf) {
            await patchAgentSwitchRow(ctx.db, messageId, { ...part, startMessageId: messageId });
        }

        await patchThread(ctx.db, thread._id, {
            // What the new agent is owed rides its first prompt, and a prompt typed on the computer asks first (`fork-hold.ts` answers only for a marked chat).
            ...((handoff.text || native?.catchUp || args.stoppedBy !== undefined) && { hasHandoff: true }),
            model: target.offer.agentKey,
            updatedAt: now,
            ...(thread.activeLeafMessageId && { activeLeafMessageId: messageId }),
        });

        return { agent: to, coldStartCostly: false, messageId, switched: true };
    }

    // The mode a cloud thread taking over from this one inherits (`modeInheritedFrom`): this thread's own, or for a computer's thread the
    // cloud thread it was switched from, so a round trip keeps the owner's mode. Read only when a cloud thread is made.
    const inheritedMode = target.kind === "host" ? null : await modeInheritedFrom(ctx, thread, userId);
    // Across the runner: a new thread that takes over, linked to this one, which stays exactly as it was.
    const forkId =
        target.kind === "host"
            ? await insertThread(ctx.db, {
                  createdBy: userId,
                  mode: "text",
                  model: target.offer.agentKey,
                  ...(thread.projectId && { projectId: thread.projectId }),
                  ...(thread.organizationId && { organizationId: thread.organizationId }),
                  // An unfiled chat keeps the organization that caps it (`capOrganizationId`); a personal one stays capped by the
                  // space it is used from, so the caller's space is not stamped on it.
                  ...(!thread.organizationId && thread.capOrganizationId && { capOrganizationId: thread.capOrganizationId }),
                  ...(thread.teamId && { teamId: thread.teamId }),
                  runner: "host",
                  status: "active",
                  tags: ["chat", "host"],
                  title: hostTitle(target.offer),
                  updatedAt: now,
                  userId,
              })
            : await insertThread(ctx.db, {
                  activeAgent: { kind: "model", model: target.model },
                  createdBy: userId,
                  // A handoff to a cloud agent keeps the mode it inherits (a computer's thread has none, so the cloud chat it came from).
                  ...(inheritedMode && { permissionMode: inheritedMode }),
                  // A thread that took over from a coding agent is marked even when the agent said nothing in words: what it read
                  // and ran is in none of this thread's rows (`threadHandoffTaint`).
                  ...((handoff.text || current.agent.kind === "host") && { hasHandoff: true }),
                  mode: "text",
                  model: target.model,
                  ...(thread.projectId && { projectId: thread.projectId }),
                  ...(thread.organizationId && { organizationId: thread.organizationId }),
                  // An unfiled chat keeps the organization that caps it, so a later switch back to a computer is checked against it.
                  ...(!thread.organizationId && thread.capOrganizationId && { capOrganizationId: thread.capOrganizationId }),
                  ...(thread.teamId && { teamId: thread.teamId }),
                  status: "active",
                  tags: ["chat"],
                  title: thread.title ?? "",
                  updatedAt: now,
                  userId,
              });

    // A locked chat stays locked: the continuation takes its passcode under an epoch of its own, before any row lands in it.
    if (isThreadLocked(thread)) {
        await inheritPasscodeHandler(ctx, { sourceThreadId: thread._id, targetThreadId: forkId });
    }

    if (target.kind === "host") {
        // The thread that takes over from a cloud one is a new host thread in the same project: the project's option decides for it as for any start.
        const project = thread.projectId ? await readableProject(ctx, thread.projectId, userId, { primary: true }) : null;

        await startOn(ctx, {
            clientId: args.clientId,
            device: target.device,
            now,
            offer: target.offer,
            origin: undefined,
            originPrompted,
            sourceThreadId: thread._id,
            taintedBy,
            threadId: forkId,
            userId,
            ...(project !== null && (await worktreeOptionFor(ctx, project, userId)) && { worktree: {} }),
        });
    }

    // The chat goes on elsewhere: it is not continued by itself in the thread it left, though that one stays as it was.
    await cancelLimitContinue(ctx, current.session);
    await insertFirstDivider(ctx, { forkId, from: current.agent, handoff, to, userId });
    await insertThreadRelationship(ctx.db, { branchType: "continuation", createdAt: now, parentThreadId: thread._id, threadId: forkId, userId });

    return { agent: to, coldStartCostly: false, forkedThreadId: forkId as string, messageId: null, switched: true };
};

/**
 * The switch a move of a chat into its own worktree ends in (`acp/move.ts#runMoveSwitch`, which has made every check): the same agent, computer and folder, a
 * new session that asks for the worktree the computer already made (its id and branch), no native plan (the agent's saved session is not loaded), and a divider
 * that is the note of the move. The handoff is the one fixed sentence about the new folder, then the carried conversation when there is one; a conversation too
 * large to hand over is cut to the note that says so, never a reason to refuse the move. Throws what a start throws (`startOn`).
 */
export const switchForMove = async (
    ctx: MutationCtx,
    args: {
        branch: string;
        copied: number;
        device: Device;
        now: number;
        offer: Offer;
        requestKey: string;
        session: Session;
        thread: Doc<"threads">;
        worktreeId: string;
    },
): Promise<SwitchResult> => {
    const { device, now, offer, session, thread } = args;
    const leaf = await leafRowOf(ctx, thread);
    const target: ResolvedTarget = { device, kind: "host", offer };
    const carried = leaf ? await handoffFor(ctx, thread, leaf, target, { lenient: true, session }) : NOTHING_TOLD;

    return await writeSwitch(ctx, {
        clientId: `move:${args.requestKey}`,
        current: { agent: sessionRefOf(session), session },
        handoff: { ...carried, text: moveHandoffOf(carried.text) },
        leaf,
        move: { branch: args.branch, copied: args.copied },
        native: undefined,
        now,
        origin: undefined,
        // What the agent being left read on the computer is in the rows the new agent is handed, so its session is marked as for any host to host switch:
        // only when something is carried. A chat with nothing to hand over (no turn yet, or right after `/clear`) is not marked.
        taintedBy: carried.text === "" ? taintOfSession(session) : mergeTaint(taintOfSession(session), HOST_HANDOFF_TAINT),
        target,
        thread,
        to: hostRefOf(device._id as string, offer),
        userId: session.userId,
        worktree: { branch: args.branch, id: args.worktreeId },
    });
};

/**
 * Whether a chat goes on in the very session Neore had open when the app stopped, its agent ended by itself (both close as `app_stopped`) or the person kept
 * another chat of its message (`given_up`), so that another
 * device may allow its requests. Not when that session was itself forked, imported or loaded by a switch of agent (`restored`: what it read before Neore held
 * it is not known), or is from before the row kept what it was given (no `taintVersion`), not after an unanswered Stop, and not on a computer whose core
 * would refuse the allow.
 */
const resumesOwnSession = ({ device, native, session, stoppedBy }: { device: Device; native: NativePlan; session: Session; stoppedBy: StoppedBy }): boolean =>
    stoppedBy !== "stop_unanswered" &&
    native.savedId === session._id &&
    session.restored !== true &&
    session.importState === undefined &&
    session.taintVersion !== undefined &&
    isResumedAllowCapable(device);

/**
 * The switch a chat that went on after its session was stopped (`acpSessions.stoppedBy`: the app stopped, or an unanswered Stop) ends in
 * (`lib/session-resume.ts`, which has made every check): the same agent, computer and folder, a new session that asks for the thread's worktree as every
 * later session does (`worktreeStartFor`), and a divider that hands the conversation over as any host to host switch does: the agent's saved session when
 * `nativePlanFor` allows it, else the whole conversation, which is stored beside a saved session too, for the load that fails (`markReattachFailed`). The taint
 * is the stopped session's, so one that read outside content never comes back clean, plus what a handoff carries, except while the chat goes on in its own
 * session ({@link resumesOwnSession}), which is handed nothing: a load that fails adds it (`ingest.ts`). The session id is keyed on the stopped session, so
 * none is resumed twice. Throws what a start throws (`startOn`). Answers whether the new session was asked to load the agent's saved one.
 */
export const switchForResume = async (
    ctx: MutationCtx,
    args: {
        device: Device;
        leaf: Doc<"messages">;
        now: number;
        offer: Offer;
        origin: TurnOrigin | undefined;
        session: Session;
        stoppedBy: StoppedBy;
        thread: Doc<"threads">;
    },
): Promise<{ native: boolean }> => {
    const { device, leaf, now, offer, session, stoppedBy, thread } = args;
    const target: ResolvedTarget = { device, kind: "host", offer };
    const current = { agent: sessionRefOf(session), session };
    const to = hostRefOf(device._id as string, offer);
    const native = await nativePlanFor(ctx, { current, leaf, target, thread, to });
    const resumed = native !== undefined && resumesOwnSession({ device, native, session, stoppedBy });

    await writeSwitch(ctx, {
        clientId: `resume:${session._id}`,
        current,
        handoff: await handoffFor(ctx, thread, leaf, target, { lenient: true, reserved: jsonBytes(`${STOPPED_NOTICES[stoppedBy]}\n\n`), session }),
        leaf,
        native,
        now,
        origin: args.origin,
        resumed,
        stoppedBy,
        taintedBy: resumed ? taintOfSession(session) : await takeoverTaint(ctx, { current, fromHost: true, leaf, thread }),
        target,
        thread,
        to,
        userId: session.userId,
    });

    return { native: native !== undefined };
};

/**
 * The switch a handoff of a chat's work ends in (`acp/handoff.ts#runHandoffSwitch`, which has made every check): to an agent on another computer, whose new
 * session asks for a worktree made from the branch the work was saved on. No saved session is loaded: one there would run in another folder. The handoff is
 * the one line that says where the work is, then the carried conversation, within the budget of any other. Throws what a start throws (`startOn`).
 */
export const switchForHandoff = async (
    ctx: MutationCtx,
    args: { device: Device; now: number; offer: Offer; seal: string; session: Session; thread: Doc<"threads">; work: HandoffWork },
): Promise<SwitchResult> => {
    const { device, now, offer, seal, session, thread, work } = args;
    const leaf = await leafRowOf(ctx, thread);
    const target: ResolvedTarget = { device, kind: "host", offer };
    const line = carriedLineOf(work);
    const carried = leaf ? await handoffFor(ctx, thread, leaf, target, { lenient: true, reserved: jsonBytes(`${line}\n\n`), session }) : NOTHING_TOLD;

    return await writeSwitch(ctx, {
        clientId: switchClickOf(work),
        current: { agent: sessionRefOf(session), session },
        handoff: { ...carried, text: carried.text === "" ? line : `${line}\n\n${carried.text}` },
        leaf,
        native: undefined,
        now,
        origin: undefined,
        // The files are what the agent being left wrote, so the session is marked whether or not a conversation goes with them.
        taintedBy: mergeTaint(taintOfSession(session), HOST_HANDOFF_TAINT),
        target,
        thread,
        to: hostRefOf(device._id as string, offer),
        userId: session.userId,
        worktree: { handoff: { id: work.handoffId, repoKey: work.repoKey, seal }, id: work.worktreeId },
    });
};

/**
 * `/clear` on a coding agent's thread: the agent gets a new session in the same thread, on the same computer, folder and
 * agent, and the session it ran in ends. Nothing is handed over: `acp/lib/pending-handoff.ts` stops at the reset row.
 * Not a switch, so it does not go through `commitHostSwitchHandler`, which refuses the same agent on purpose.
 */
export const clearHostSessionHandler = async (
    ctx: MutationCtx,
    args: { clientId: string; organizationId?: string; threadId: Id<"threads">; unlockProof?: string; userId: string },
): Promise<{ messageId: string }> => {
    const { now } = ctx;
    const { thread } = await requireThreadPermission(ctx, args.threadId, args.userId, "write", args.unlockProof);

    if (thread.userId !== args.userId) {
        throw new LunoraError("FORBIDDEN", "Only the owner of a chat can clear its context");
    }

    if (!isHostRunThread(thread)) {
        throw new LunoraError("BAD_REQUEST", "This chat does not run on a coding agent");
    }

    if (await isWorkerThread(ctx, thread._id)) {
        throw new LunoraError("BAD_REQUEST", "A worker's chat takes its messages from its lead");
    }

    // The new session runs on a computer as the user: the chat must pass the rule a switch to a computer is held to.
    if (!(await loadEligibleThread(ctx, thread._id, args.userId))) {
        throw new LunoraError("BAD_REQUEST", "A shared, public or group chat cannot be handed to a computer");
    }

    const leaf = await leafRowOf(ctx, thread);
    const current = leaf ? await currentAgent(ctx, thread, leaf) : null;

    if (!leaf || !current || current.agent.kind !== "host") {
        throw new LunoraError("BAD_REQUEST", "There is no coding agent session to clear");
    }

    if (isGivenUpNow(current.session, now)) {
        throw givenUpError();
    }

    if (activeMove(current.session, now) !== undefined) {
        throw movingError();
    }

    if (await liveHostStream(ctx, thread._id)) {
        throw new LunoraError("CONFLICT", "Wait for the reply to finish, or stop it, before clearing the context", {
            data: { code: CONTEXT_CLEAR_CONFLICT.replyRunning },
        });
    }

    // A session still opening, or a turn the computer has not reported back, is not a place to leave from.
    if (current.session?.status === "starting" || current.session?.status === "busy") {
        throw new LunoraError("CONFLICT", "Wait for the agent to be ready before clearing the context", {
            data: { code: CONTEXT_CLEAR_CONFLICT.agentStarting },
        });
    }

    // A click already answered stays answered, whatever the cap has become since.
    if (await hasClaim(ctx, "switch", claimKeyOf(args))) {
        throw new LunoraError("CONFLICT", "This clear was already made", { data: { code: CONTEXT_CLEAR_CONFLICT.alreadyMade } });
    }

    // A clear opens a new session on the computer, so it is held to the organization's cap as a start is.
    const refused = await hostOrganizationRefusalCode(ctx, hostOrganizationOf(thread, args.organizationId), args.userId);

    if (refused) {
        throw new LunoraError("FORBIDDEN", "Your organization does not allow a new agent session for this chat", {
            data: { code: CONTEXT_CLEAR_ORGANIZATION[refused] },
        });
    }

    if (!(await claimOnce(ctx, "switch", claimKeyOf(args), AGENT_SWITCH_CLAIM_TTL_MS, args.userId))) {
        throw new LunoraError("CONFLICT", "This clear was already made", { data: { code: CONTEXT_CLEAR_CONFLICT.alreadyMade } });
    }

    const limited = await checkRateLimit(ctx, "hosts/start:free", { key: args.userId });

    if (!limited.ok) {
        throw new LunoraError("TOO_MANY_REQUESTS", "Too many coding agents were started in a short while. Try again in a minute.");
    }

    // The same agent, folder and computer as the session being cleared.
    const target = await resolveTarget(
        ctx,
        {
            clientId: args.clientId,
            target: { agentKey: current.agent.agentKey, folderId: current.agent.folderId, hostId: current.agent.hostId as Id<"devices">, kind: "host" },
            threadId: args.threadId,
            unlockProof: args.unlockProof,
            userId: args.userId,
        },
        thread,
        now,
    );

    if (target.kind !== "host") {
        throw new LunoraError("BAD_REQUEST", "This chat does not run on a coding agent");
    }

    // The reset row goes in BEFORE the new session: a session created after it is the clear's own, which a later switch
    // back may reload (`nativePlanFor` reloads only sessions newer than the newest reset).
    const last = await getMaxMessage(ctx, thread._id);
    const messageId = await insertContextResetRow(ctx.db, {
        order: (last?.order ?? -1) + 1,
        ...(thread.activeLeafMessageId && { parentMessageId: leaf._id }),
        threadId: thread._id,
        userId: args.userId,
    });

    await patchThread(ctx.db, thread._id, {
        contextResetMessageId: messageId,
        hasContextReset: true,
        ...(thread.activeLeafMessageId && { activeLeafMessageId: messageId }),
        updatedAt: now,
    });

    await startOn(ctx, {
        clientId: args.clientId,
        device: target.device,
        now,
        offer: target.offer,
        origin: undefined,
        originPrompted: false,
        sourceThreadId: thread._id,
        // A fresh agent that is handed nothing of the conversation before the reset (`pendingHandoffOf` stops at it): it holds no content
        // from outside the person's own words, so the start is signed with none, and the old session's taint ends with it.
        taintedBy: [],
        threadId: thread._id,
        userId: args.userId,
    });

    if (current.session && current.session.status !== "ended") {
        await endSessionRow(ctx, current.session, now);
    }

    // The stopped prompt is behind the reset now.
    await cancelLimitContinue(ctx, current.session);

    ctx.log.event("acp.clear_context", { threadId: thread._id });

    return { messageId };
};

export const clearHostSession = internalMutation
    .input({
        clientId: v.string().max(MAX_LENGTH.id),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ messageId: v.string() }))
    .mutation(async ({ args, ctx }) => await clearHostSessionHandler(ctx, args));

/** Whether a switch of this thread is the host switch's: the thread runs on a computer. A fact about the thread, not a permission. */
export const isHostSwitchSource = internalQuery
    .input({ threadId: v.id("threads") })
    .output(v.boolean())
    .query(async ({ args, ctx }) => isHostRunThread(await ctx.db.threads.findFirst({ where: { _id: args.threadId } })));

export const commitHostSwitch = internalMutation
    .input({
        clientId: v.string().max(MAX_LENGTH.id),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        target: vSwitchTarget,
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            agent: vSwitchAgentRef,
            coldStartCostly: v.boolean(),
            forkedThreadId: v.optional(v.string()),
            messageId: v.union(v.string(), v.null()),
            switched: v.boolean(),
        }),
    )
    .mutation(async ({ args, ctx }) => await commitHostSwitchHandler(ctx, args));

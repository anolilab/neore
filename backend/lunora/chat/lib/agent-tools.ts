/**
 * Builds the tool set an agent run gets: built-ins for the search mode, the
 * user's MCP tools, and the per-tool permission layer applied over both.
 *
 * Shared by the interactive run (`runStreamingAgent`) and the post-approval
 * continuation (`continueAfterToolApproval`, both in `chat/execute.ts`) so both
 * see the same tools under the same permissions — the continuation re-executes a
 * tool by name out of this set.
 */
import { stripHiddenText } from "@neore/ai/utils";
import type { MCPClient } from "@ai-sdk/mcp";
import type { LanguageModel, ToolSet } from "ai";

import { internal } from "../../_generated/internal";
import { applyBotToolSelection } from "../../bots/tool-selection";
import type { RunToolSelection } from "../../bots/run-tool-selection";
import { NO_TOOLS_RUN_SELECTION } from "../../bots/run-tool-selection";
import type { BotToolSelection, ToolOrigin } from "../../bots/tool-selectors";
import {
    connectorServerKey,
    deviceServerKey,
    NO_TOOLS_SELECTION,
    selectionKeeps,
    selectionMayKeepDevices,
    selectionMayKeepServer,
    selectionServerKey,
} from "../../bots/tool-selectors";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import type { ConnectorStatePart } from "../../agent/connector-state-shape";
import { CONNECTOR_SIGN_IN_FLAG } from "../../agent/connector-state-shape";
import { levelOfConnection, toolOfferedAt } from "../../connectors/access-levels";
import { getConnectorMcpServers, withMcpServerGrants } from "../../connectors/lib/grant-runtime";
import { isFeatureFlagEnabled } from "../../lib/feature-flag";
import { toolsLogger } from "../../lib/logger";
import { withoutUndefined } from "../../lib/patch";
import { urlCarriesLogin } from "../../lib/url-login";
import type { DeviceToolsResult } from "./device-tools";
import { buildDeviceTools } from "./device-tools";
import type { AutoApprovals } from "./low-risk-approval";
import { createRunLowRiskCheck } from "./low-risk-check";
import { sharedServerKeys } from "../../projects/tool-choice-rules";
import { readRunProjectToolChoice } from "./project-tool-choice";
import type { McpToolLabels } from "./mcp-tool-labels";
import type { ConnectorSignInCalls } from "./connector-sign-in-pause";
import { withConnectorSignInPause } from "./connector-sign-in-pause";
import type { MCPServerConfig } from "./mcp-tools";
import { mcpToolOrigin } from "./mcp-tool-fingerprint";
import { closeMCPClients, getMCPTools } from "./mcp-tools";
import { taskMetaOf } from "./mcp-task-meta";
import { isSafeToRepeat } from "./repeatable-tools";
import { type DeferredTool, deferServerTools, deferToCore } from "./tool-discovery";
import { connectorTrustId, mcpTrustId } from "./low-risk-trust";
import type { ToolProgressSink } from "./mcp-progress";
import { clampThreadMode } from "../../auth/lib/thread-mode-ceiling";
import { readRunThreadOffServers } from "./run-thread-off";
import type { ThreadPermissionMode } from "./thread-permission-mode";
import type { SearchMode } from "./tool-builder";
import { SHELL_JOB_OUTPUT_TOOL } from "../../devices/lib/constants";
import { ToolName } from "../tools";
import type { ScopePair } from "../../memory/retrieve-ranking";
import { instructionReadTool } from "../tools/instruction-read";
import { readDocumentTool } from "../tools/read-document";
import { READ_DOCUMENT_TOOL } from "../../lib/extracted-text";
import { waitForSubAgentsTool } from "../tools/wait-for-sub-agents";
import {
    MESSAGE_WORKER_TOOL_NAME,
    SUB_AGENT_TOOL_NAME,
    taskIdOfChainSource,
    WAIT_FOR_SUB_AGENTS_BUDGET_MS,
    WAIT_FOR_SUB_AGENTS_TOOL_NAME,
} from "../../sub-agents/logic";
import { type ListedProcedure, procedureReadTool, type ProcedureReadRun } from "../tools/procedure-read";
import { PROCEDURE_READ_TOOL } from "./person-tools";
import { ARRANGE_CHATS_TOOL_NAME, LIST_CHATS_TOOL_NAME } from "./arrange-chats-input";
import { SCHEDULE_FOLLOW_UP_TOOL_NAME as FOLLOW_UP_TOOL } from "./follow-up-input";
import { admittedKnowledgeSearchTool } from "../tools/knowledge-search";
import { INSTRUCTION_READ_TOOL, type RunInstruction } from "../../projects/rule-files";
import { UPDATE_PROJECT_TOOL_NAME } from "../../projects/agent-update-input";
import { CREATE_AGENT_TOOL_NAME } from "../../skills/agent-creation-input";
import { getToolsForModelAndMode, LEAN_CORE_TOOLS, listBuiltInTools, PULL_REQUEST_TOOLS } from "./tool-builder";
import { readRunCeiling, readRunPermissionSpace } from "./run-permission-cap";
import type { ToolDescriptor, ToolPermissionOverrides } from "./tool-permissions";
import type { RunOrigin } from "./tool-run-config";
import { applyToolPermissions, toolPermissionKey } from "./tool-permissions";

/**
 * The built-ins for a run the stream gate admitted under its chat's lock: the
 * knowledge search tool that may reach the chat's own locked files. Every other
 * run keeps the fail-closed tool. Set only by `runStreamingAgent` and the group
 * turn, both after `streamRunThread`.
 */
export const withAdmittedBuiltIns = (builtIns: ToolSet, admittedRun: boolean | undefined): ToolSet =>
    admittedRun && builtIns[ToolName.KnowledgeSearch] ? { ...builtIns, [ToolName.KnowledgeSearch]: admittedKnowledgeSearchTool } : builtIns;

/** The learned procedures a run lists and the scopes `procedure_read` reads them in. */
export interface ProcedureOffer {
    listed: ReadonlyArray<ListedProcedure>;
    scopes: ReadonlyArray<ScopePair>;
}

export interface BuildAgentToolsOptions {
    /** Set ONLY by a run the stream gate admitted under the chat's lock (`streamRunThread`). See {@link withAdmittedBuiltIns}. */
    admittedRun?: boolean;
    autoMediaEnrichment?: boolean;
    /**
     * Where the bot whose tool selection narrows these tools is found (`bots/tool-selection.ts`): the bot a run names, or the
     * thread it runs for (a sub-agent child's chain leads to its lead's bot). Omitted, `threadId`, else `permissionModeThreadId`.
     * `ownerId` (a continuation): a named bot that is gone or not that user's gives no tools.
     */
    botLookup?: { botId?: string; ownerId?: string; threadId?: string };
    /** The task, trigger or eval whose sub-agent chain this run is (`chainSourceKey`): a task's project narrows its sub-agents like its own run. */
    chainSource?: string;
    /** The round of that task the run is in (`taskRuns` id): sent with its calls to servers (`mcp-task-meta.ts`). */
    chainTaskRunId?: string;
    /**
     * The thread an INTERACTIVE run is in: offers the user's online devices'
     * tools (`device-tools.ts`), when that thread may reach them at all (the
     * user owns it alone). Ignored when `headless` — nobody is at the device.
     */
    deviceThreadId?: string;
    /**
     * No human is present (triggers, messenger, workflows). `ask` tools are
     * omitted instead of pausing for an approval nobody can give.
     */
    headless?: boolean;
    /** Headless only: built-ins whose `ask` the run inherited an approval for (`ToolPermissionOptions.headlessApproved`). */
    headlessApproved?: ReadonlyArray<string>;
    /** Headless only: keep `ask` tools for a run that pauses for its owner's answer (`ToolPermissionOptions.headlessCanAsk`). */
    headlessCanAsk?: boolean;
    /** Headless only, with `headlessCanAsk`: also keep `askUser` (`ToolPermissionOptions.headlessMayQuestion`). */
    headlessMayQuestion?: boolean;
    /** Whether an admin acting as the person, or their browser extension, started the run; absent, it is not known (`buildDeviceTools`). */
    impersonated?: boolean;
    /**
     * The project's `auto` rule files the run lists: offers `instruction_read` over them as one more built-in candidate, so the
     * organization's cap, a skill's disabled tools, a bot's selection and the user's permissions remove it like any other.
     * Omitted or empty, no such tool; a snapshot rebuild that names the tool keeps it over an empty list, so a file removed since
     * is answered as not found. The caller lists the files only when the result still has the tool. A promise, because the
     * files come with the run's context, which loads while the tools are built.
     */
    instructions?: Promise<ReadonlyArray<RunInstruction>> | ReadonlyArray<RunInstruction>;
    /** Offer a short core and let the model find the rest: the endpoint's owner said its models do better with few tools (`leanTools`). */
    lean?: boolean;
    /** Interactive runs: where a long MCP call's progress is shown. Omitted, none is relayed. */
    mcpProgress?: ToolProgressSink;
    /** Restrict MCP servers to these names; empty/undefined means every enabled server. */
    mcpServerNames?: string[];
    model: LanguageModel | string;
    /**
     * The organization the run was started from, whose policy caps its tools (`org-policy.md` §6a). A thread's stored
     * organization takes precedence over it when a `threadId` is given. `null` is the personal space (no policy).
     */
    organizationId: string | null;
    /** Who started the run, when not the person at the app: an API key's run gets no device tools and no `auto` tool. */
    origin?: RunOrigin;
    /**
     * The run is one assistant answering a person in their own chat: a connector tool that goes signed out waits for their sign-in
     * (`connector-sign-in-pause.ts`). Set by the interactive run and its approval continuation, never by a group turn or a run nobody watches.
     */
    pauseForConnectorSignIn?: boolean;
    /**
     * The thread whose permission mode applies to these tools, when it is not `threadId`: a group turn's speakers build their tools
     * without a thread of their own, but the mode is the group thread's. Omitted, the mode is read for `threadId`.
     */
    permissionModeThreadId?: string;
    /**
     * Who started the turn, when the tools are built as someone else: an approval resumes a run as the thread's owner, so the
     * mode is read for the person the snapshot names — `full` is the owner's to give, not a collaborator's. Omitted, `userId`.
     */
    permissionModeUserId?: string;
    /**
     * The owner's learned procedures the run lists: offers `procedure_read` over them as one more built-in candidate, removed like
     * `instruction_read` by the cap, a skill, a bot's selection and the user's permissions. Omitted or empty, no such tool; a snapshot
     * rebuild that names the tool keeps it over an empty list, which answers every read as not found. The caller lists them only while
     * the result still has the tool. A promise, because the rows come with the run's context, which loads while the tools are built.
     */
    procedures?: Promise<ProcedureOffer> | ProcedureOffer;
    /**
     * A project the SERVER knows this run belongs to, when its chat does not say (a task's own project, whose thread does not exist yet):
     * the person's own choice of servers for it narrows the run (`project-tool-choice.ts`). Never a client's value. The project of the
     * run's thread (`threadId`, else `permissionModeThreadId`, else the bot lookup's thread: a sub-agent child's lead) is read as well.
     */
    projectId?: string;
    /** Ask for the connectors and own servers this run could not use (`BuildAgentToolsResult.signedOutConnectors`): the interactive chat run only. */
    reportSignedOutConnectors?: boolean;
    searchMode: SearchMode;
    /**
     * An invoked skill's tool config. It only changes the CANDIDATES: extra
     * tools are offered to the permission layer like any built-in, so a tool the
     * user set to `off` is removed and an `ask` tool still needs approval. A
     * skill can narrow the toolset, never widen it past the user's permissions.
     */
    skillTools?: { additionalTools?: string[]; disabledTools?: string[] };
    /**
     * Rebuild a paused run exactly (post-approval continuation). MCP servers are
     * EXACTLY these names (empty = none) and the result is narrowed to
     * `toolNames` — never wider than what the original run had.
     */
    snapshot?: { mcpServerNames: string[]; toolNames: string[] };
    /**
     * The thread an INTERACTIVE run is in. With it, the user's opt-in quick check for low-risk `ask` calls
     * (`low-risk-approval.ts`) applies when the setting is on and the thread is one only they write to. Omitted, every
     * `ask` tool pauses for a person.
     */
    threadId?: string;
    /** Headless only: the mode of the bot the run belongs to, or of the chat that started a sub-agent (`readLeadMode`), applied only where it asks more (`ToolPermissionOptions.unattendedMode`). */
    unattendedMode?: ThreadPermissionMode;
    /**
     * Resolves to whether the run's prompt carries knowledge, memory or project context (`RunContext.untrustedContext`).
     * The quick check never runs after any of them; omitted, that is unknown and counts as present. A promise, because
     * the tools are built while the context loads.
     */
    untrustedContext?: Promise<boolean> | boolean;
    userId: string;
}

export interface BuildAgentToolsResult {
    /** Calls the quick check let run unasked, by tool call id. Fills as the run goes; `finishRun` stamps them onto the saved calls. */
    autoApprovals: AutoApprovals;
    /** Calls this run paused as a sign-in request, by tool call id, with the connector's slug. Fills as the run goes (`connector-sign-in-pause.ts`). */
    connectorSignInCalls?: ConnectorSignInCalls;
    /** The server tools not offered until `findTools` finds them (`tool-discovery.ts`); pass to `offerLoadedToolsEachStep`. */
    deferred?: DeferredTool[];
    /** MUST be closed by the caller (`closeMCPClients`) once the run finishes. */
    mcpClients: MCPClient[];
    /** Runtime name -> real server and tool, for every MCP tool in `tools`. Stamped onto saved tool calls for display. */
    mcpLabels: McpToolLabels;
    /** Enabled MCP servers this run connected to — recorded in approval snapshots. */
    mcpServerNames: string[];
    /** Runtime name -> fingerprint, for every MCP tool in `tools` (`mcp-tool-fingerprint.ts`). Recorded in approval snapshots. */
    mcpToolFingerprints: Record<string, string>;
    /** Runtime name -> origin, for every MCP tool in `tools` (`mcpToolOrigin`). Recorded in approval snapshots. */
    mcpToolOrigins: Record<string, string>;
    /**
     * Runtime tool name -> stable permission key, for every tool in `tools`.
     * Recorded in approval snapshots so "Always allow" writes the right key
     * without re-deriving it from the runtime name.
     */
    permissionKeys: Record<string, string>;
    /** Servers this run would have connected to whose address carries a login: refused at connect (`assertSafeMcpUrl`), so none of their tools is offered. */
    refusedServers?: string[];
    /** The runtime names of the tools a resume may call again after a worker died inside one (`repeatable-tools.ts`). */
    repeatable: string[];
    /** The runtime names of the tools whose permission is `ask`: each call needs an approval (`applyToolPermissions`). */
    requiresApproval: string[];
    /**
     * Connectors the person signed in to that this run could not use (signed out, or failing), when the caller asked
     * (`reportSignedOutConnectors`). The run tells the model and leaves a note on the reply (`agent/connector-state-shape.ts`).
     */
    signedOutConnectors?: ConnectorStatePart[];
    tools: ToolSet;
    /** Headless only: `server: tool` of each MCP or connector tool that sends or pays and was left out, as nobody can approve it. */
    unattendedSendOrPay?: string[];
}

/** Whether `readDocument` is offered: the chat holds a document with text. A snapshot rebuild keeps the tool as the paused run had it. Never throws. */
const threadHoldsDocumentText = async (ctx: ActionCtx, threadId: string | undefined, snapshot: boolean): Promise<boolean> => {
    if (threadId === undefined) {
        return false;
    }

    if (snapshot) {
        return true;
    }

    try {
        return (await ctx.runQuery(internal.agent.files.threadHasDocumentText, { threadId: threadId as Id<"threads"> })) === true;
    } catch (error) {
        toolsLogger.warn("[TOOLS] Documents of the chat unavailable:", error);

        return false;
    }
};

/**
 * The connectors this run wanted and has no server for: unusable per their stored status, and not among the servers just
 * built (a grant that revived by a refresh is in them). Never throws: a failed read tells the model nothing and fails nothing.
 */
const readSignedOutConnectors = async (
    ctx: ActionCtx,
    userId: string,
    built: ReadonlyArray<MCPServerConfig>,
    keep: ((slug: string) => boolean) | undefined,
): Promise<ConnectorStatePart[]> => {
    try {
        const listed = await ctx.runQuery(internal.connectors.signed_out.listSignedOutConnectors, { userId });
        const connected = new Set(built.map((server) => server.connectorSlug));

        return listed.filter((part) => !connected.has(part.slug) && (keep === undefined || keep(part.slug)));
    } catch (error: unknown) {
        toolsLogger.warn("[TOOLS] Signed-out connectors unavailable:", error);

        return [];
    }
};

/**
 * The person's own servers among the run's that need signing in again, for the same line and note. Read only when one of them has no
 * sign-in in this run, and the rollout flag is asked only when there is something to report. A failed read reports nothing.
 */
const readSignedOutServers = async (ctx: ActionCtx, userId: string, selected: ReadonlyArray<MCPServerConfig>): Promise<ConnectorStatePart[]> => {
    const unsigned = new Set(selected.filter((server) => !server.connectorSlug && !server.oauth).map((server) => server.name));

    if (unsigned.size === 0) {
        return [];
    }

    try {
        const listed = await ctx.runQuery(internal.connectors.signed_out.listSignedOutServers, { userId });
        const parts = listed.filter((part) => unsigned.has(part.slug));

        return parts.length > 0 && (await isFeatureFlagEnabled(CONNECTOR_SIGN_IN_FLAG, userId)) ? parts : [];
    } catch (error: unknown) {
        toolsLogger.warn("[TOOLS] Signed-out servers unavailable:", error);

        return [];
    }
};

/** The selection of the bot a run belongs to. Fails closed: one that cannot be read gives no tools, never more than the bot chose. */
const readBotToolSelection = async (
    ctx: ActionCtx,
    lookup: NonNullable<BuildAgentToolsOptions["botLookup"]>,
    userId: string,
): Promise<RunToolSelection | null> => {
    if (lookup.botId === undefined && lookup.threadId === undefined) {
        return null;
    }

    try {
        return await ctx.runQuery(internal.bots.functions.getBotToolSelectionForRun, withoutUndefined(lookup));
    } catch (error: unknown) {
        toolsLogger.warn("[TOOLS] Bot tool selection unavailable, offering no tools:", error, { ...lookup, userId });

        return NO_TOOLS_RUN_SELECTION;
    }
};

/** The tools that write a mark on the chat itself. */
const CHAT_MARK_TOOLS: ReadonlySet<string> = new Set([ToolName.KeepChatAfterMerge, ToolName.LinkIssue]);

/**
 * The tools the task whose run this is allows, and those it never gets (`tasks/scope.ts`), as a selection; `null` when it names none or the
 * run is no task's. Fails closed like the bot's.
 */
const readTaskToolSelection = async (ctx: ActionCtx, chainSource: string | undefined, userId: string): Promise<BotToolSelection | null> => {
    const taskId = taskIdOfChainSource(chainSource);

    if (taskId === undefined) {
        return null;
    }

    try {
        const { tools, withheld } = await ctx.runQuery(internal.tasks.scope.getTaskRunLimits, { taskId, userId });

        return tools || withheld ? { ...(tools && { allow: tools }), exclude: withheld ?? [] } : null;
    } catch (error: unknown) {
        toolsLogger.warn("[TOOLS] Task tool limits unavailable, offering no tools:", error, { taskId, userId });

        return NO_TOOLS_SELECTION;
    }
};

/**
 * The chat's own marks a run in this thread may write: both in the threads the pull request tools may run in, with or without a
 * linked pull request, and `keepChatAfterMerge` only while the owner archives merged chats. A failed read leaves its tool out.
 */
const offeredChatMarkTools = async (ctx: ActionCtx, threadId: string, userId: string): Promise<string[]> => {
    const offer = async (name: ToolName, read: Promise<boolean>): Promise<string[]> => {
        try {
            return (await read) ? [name] : [];
        } catch (error) {
            toolsLogger.warn(`[TOOLS] Eligibility of ${name} unavailable:`, error);

            return [];
        }
    };
    const offered = await Promise.all([
        offer(ToolName.LinkIssue, ctx.runQuery(internal.source_control.issue_agent.issueLinkAllowed, { threadId, userId })),
        offer(ToolName.KeepChatAfterMerge, ctx.runQuery(internal.source_control.merge_keep.keepAfterMergeOffered, { threadId, userId })),
    ]);

    return offered.flat();
};

/** They join a run only when it has what they act on: a chat that may take the mark, a computer that can leave a command running. */
const THREAD_CHECKED_TOOLS: ReadonlySet<string> = new Set([...CHAT_MARK_TOOLS, ToolName.WaitForPerson]);

/**
 * The tools offered only for a person at their own chat: `scheduleFollowUp`, `createAgent`, `updateProject`, `listChats` and
 * `arrangeChats`. A run nobody is at, an outside
 * agent's run and a group turn (no thread of its own) are never offered them; a continuation is offered one only when its paused
 * run had it, and only while the read still says yes. A failed read offers nothing.
 */
const OWNER_CHAT_TOOLS: ReadonlySet<string> = new Set([
    ARRANGE_CHATS_TOOL_NAME,
    CREATE_AGENT_TOOL_NAME,
    FOLLOW_UP_TOOL,
    LIST_CHATS_TOOL_NAME,
    UPDATE_PROJECT_TOOL_NAME,
]);

const offeredOwnerChatTools = async (
    ctx: ActionCtx,
    run: Pick<BuildAgentToolsOptions, "headless" | "origin" | "snapshot" | "threadId" | "userId">,
): Promise<string[]> => {
    const { headless, origin, snapshot, threadId, userId } = run;

    if (headless || origin === "outside_agent" || threadId === undefined) {
        return [];
    }

    const args = { threadId: threadId as Id<"threads">, userId };
    const offer = async (name: string, read: () => Promise<boolean>): Promise<string[]> => {
        if (snapshot !== undefined && !snapshot.toolNames.includes(name)) {
            return [];
        }

        try {
            return (await read()) ? [name] : [];
        } catch (error: unknown) {
            toolsLogger.warn(`[TOOLS] ${name} eligibility unavailable:`, error);

            return [];
        }
    };
    const sidebarOffered = async (): Promise<boolean> => await ctx.runQuery(internal.chat.sidebar_agent.sidebarToolsOffered, args);
    const offered = await Promise.all([
        offer(FOLLOW_UP_TOOL, async () => await ctx.runQuery(internal.chat.follow_ups.followUpOffered, args)),
        offer(LIST_CHATS_TOOL_NAME, sidebarOffered),
        offer(ARRANGE_CHATS_TOOL_NAME, sidebarOffered),
        offer(CREATE_AGENT_TOOL_NAME, async () => await ctx.runQuery(internal.skills.agent_creation.agentCreationOffered, args)),
        offer(UPDATE_PROJECT_TOOL_NAME, async () => await ctx.runQuery(internal.projects.agent_update.projectUpdateOffered, args)),
    ]);

    return offered.flat();
};

export const buildAgentTools = async (ctx: ActionCtx, options: BuildAgentToolsOptions): Promise<BuildAgentToolsResult> => {
    const {
        admittedRun,
        autoMediaEnrichment,
        botLookup = { threadId: options.threadId ?? options.permissionModeThreadId },
        chainSource,
        chainTaskRunId,
        deviceThreadId,
        headless,
        headlessApproved,
        headlessCanAsk,
        headlessMayQuestion,
        impersonated,
        instructions,
        lean,
        mcpProgress,
        mcpServerNames,
        model,
        organizationId,
        origin,
        pauseForConnectorSignIn,
        permissionModeThreadId,
        permissionModeUserId,
        procedures,
        projectId,
        searchMode,
        skillTools,
        snapshot,
        threadId,
        unattendedMode,
        untrustedContext = true,
        userId,
    } = options;
    const modeThreadId = permissionModeThreadId ?? threadId;

    // Built-ins beyond the search mode's set: a skill's extra tools on a fresh
    // run, or — on a snapshot rebuild — every built-in the paused run had (a
    // skill's extra tool is not in the mode's set, and the narrowing below keeps
    // this from ever exceeding the snapshot). Unavailable tools are never added.
    const availableBuiltIns = new Set(listBuiltInTools().flatMap((tool) => (tool.available ? [tool.name as string] : [])));
    // A skill never adds the pull request tools or the `THREAD_CHECKED_TOOLS`: they join a run only through the checks below (a
    // snapshot rebuild keeps the ones its run had, and each tool checks the thread again when it runs).
    // Nor the owner-chat tools: they join only on a positive read below (`offeredOwnerChatTools`), never because a skill or a
    // snapshot names them.
    const baseExtraBuiltIns = (
        snapshot
            ? snapshot.toolNames
            : (skillTools?.additionalTools ?? []).filter((name) => !PULL_REQUEST_TOOLS.includes(name) && !THREAD_CHECKED_TOOLS.has(name))
    ).filter((name) => !OWNER_CHAT_TOOLS.has(name));
    const linkThreadId = threadId ?? deviceThreadId;

    // The cap is read beside the reads that do not depend on it. Under `off` every tool is removed, so no quick-check, MCP,
    // connector or pull request work (token refresh included) starts. A failed read caps at `ask` (`org-policy.md` §6a).
    const preferences = Promise.all([
        ctx.runQuery(internal.auth.functions.getMCPServersQuery, { userId }),
        ctx.runQuery(internal.chat.tool_permissions.getToolPermissionsQuery, { userId }),
        // A run nobody is at inherits no time-boxed allow, so it does not even read them.
        headless ? {} : ctx.runQuery(internal.chat.tool_permissions.getToolPermissionGrantsQuery, { userId }),
    ]);

    // Handled here so a failed preference read is not reported as unhandled when an `off` run never awaits it.
    preferences.catch(() => undefined);

    const { cap: permissionCap, organizationId: runSpace } = await readRunPermissionSpace(ctx, { organizationId, threadId });

    // Decided before the preferences are awaited: a failed preference read cannot take down a run that offers no tools.
    // A headless run below `auto` that cannot pause offers none either: the cap holds every tool at `ask` or `off`, and
    // with nobody to answer, each `ask` is removed (`resolveToolPermission`). One that pauses keeps its `ask` tools.
    if (permissionCap === "off" || (headless && !headlessCanAsk && permissionCap !== "auto")) {
        return {
            autoApprovals: {},
            deferred: [],
            mcpClients: [],
            mcpLabels: {},
            mcpServerNames: [],
            mcpToolFingerprints: {},
            mcpToolOrigins: {},
            permissionKeys: {},
            repeatable: [],
            requiresApproval: [],
            tools: {},
        };
    }

    // The person's own choice of servers for the run's project, started beside the preference reads (after the cap, so an `off` run
    // starts nothing). The connector read below awaits it, so a server it leaves out is never connected, signed in or refreshed. Never
    // rejects: a failed read keeps no server. The project is the run's thread's (a group turn's, a sub-agent child's lead) or a task's own.
    const choiceThreadId = threadId ?? permissionModeThreadId ?? botLookup.threadId;
    const projectChoiceRead = readRunProjectToolChoice(ctx, {
        ...(chainSource !== undefined && { chainSource }),
        ...(projectId !== undefined && { projectId }),
        ...(choiceThreadId !== undefined && { threadId: choiceThreadId }),
        userId,
    });

    // The servers the owner turned off for this chat narrow the run the same way, and are read beside the project's choice.
    const threadOffRead = readRunThreadOffServers(ctx, choiceThreadId);

    const [allMcpServers, overrides, timedGrants] = await preferences;

    const selectionRead = readBotToolSelection(ctx, botLookup, userId);
    const taskSelectionRead = readTaskToolSelection(ctx, chainSource, userId);
    const [quickCheckOn, connectorRun, pullRequestTools, markTools, threadRead, runToolSelection, ownerChatTools, projectChoice, threadOff, runCeiling] =
        await Promise.all([
            // Nobody answers in a headless run, and an outside agent's calls stay `ask` because only the app approves them.
            // Under a cap below `auto` the quick check is off anyway, so its eligibility and trusted servers are not read.
            headless || origin === "outside_agent" || threadId === undefined || permissionCap !== "auto"
                ? false
                : // A failed read turns the quick check off; it must not take the run down.
                  ctx
                      .runQuery(internal.chat.tool_permissions.getLowRiskApprovalContext, {
                          ...(organizationId && { organizationId }),
                          threadId: threadId as Id<"threads">,
                          userId,
                      })
                      .catch((error: unknown) => {
                          toolsLogger.warn("[TOOLS] Quick-check eligibility unavailable:", error);

                          return false;
                      }),
            // A broken connector must never take the run down with it. A connector the bot could keep no tool of is not set up at
            // all: no token is obtained or refreshed for it, and a failed refresh is not recorded against its grant.
            Promise.all([selectionRead, projectChoiceRead, threadOffRead, taskSelectionRead])
                .then(async ([read, choice, off, taskPicked]) => {
                    const picked = read?.selection;
                    // The bot's pick, the person's choice for the run's project and the servers turned off for the chat narrow the same set:
                    // a connector any of them leaves out is not set up, and not reported as signed out either.
                    const keep =
                        picked || taskPicked || choice.narrows || off.narrows
                            ? (slug: string) =>
                                  (!picked || selectionMayKeepServer(picked, connectorServerKey(slug))) &&
                                  selectionMayKeepServer(taskPicked, connectorServerKey(slug)) &&
                                  choice.keepsConnector(slug) &&
                                  off.keepsConnector(slug)
                            : undefined;
                    const built = await getConnectorMcpServers(ctx, userId, keep);

                    // Read after the servers are built, so a grant this run just found dead is already marked. The rollout flag is asked
                    // only when there is something to report: a person with every connector usable never waits for it.
                    const signedOut = options.reportSignedOutConnectors === true ? await readSignedOutConnectors(ctx, userId, built, keep) : [];

                    return { servers: built, signedOut: signedOut.length > 0 && (await isFeatureFlagEnabled(CONNECTOR_SIGN_IN_FLAG, userId)) ? signedOut : [] };
                })
                .catch((error: unknown) => {
                    toolsLogger.warn("[TOOLS] Connector servers unavailable:", error);

                    return { servers: [] as MCPServerConfig[], signedOut: [] as ConnectorStatePart[] };
                }),
            // The pull request tools join only a thread with a linked pull request; a snapshot rebuild already names them.
            snapshot || linkThreadId === undefined
                ? []
                : ctx
                      .runQuery(internal.source_control.pr_agent.linkedPullRequestsOfThread, { threadId: linkThreadId, userId })
                      .then((linked) => (linked && linked.links.length > 0 ? PULL_REQUEST_TOOLS : []))
                      .catch((error: unknown) => {
                          toolsLogger.warn("[TOOLS] Pull request links unavailable:", error);

                          return [];
                      }),
            snapshot || linkThreadId === undefined ? [] : offeredChatMarkTools(ctx, linkThreadId, userId),
            // A headless run ignores the thread's mode, so it does not read it; a sub-agent's caller hands in its lead's (`unattendedMode`). A failed read fails closed (supervised) even for a
            // thread with no stored mode: the read cannot tell, and restoring the automatic defaults could undo a mode the owner chose.
            headless || modeThreadId === undefined
                ? undefined
                : ctx
                      .runQuery(internal.chat.tool_permissions.getThreadPermissionMode, {
                          // The space the run started in, for a thread with no organization of its own: the ceiling must not lapse there.
                          ...(organizationId && { organizationId }),
                          threadId: modeThreadId as Id<"threads">,
                          userId: permissionModeUserId ?? userId,
                      })
                      .catch((error: unknown) => {
                          toolsLogger.warn("[TOOLS] Thread permission mode unavailable, using supervised:", error);

                          // The read cannot tell whether an organization ceiling is behind it, so the coding-agent tool is held too.
                          return { ceiling: "supervised" as const, mode: "supervised" as const };
                      }),
            selectionRead,
            offeredOwnerChatTools(ctx, { headless, origin, snapshot, threadId, userId }),
            projectChoiceRead,
            threadOffRead,
            // A run that reads no thread mode (headless, or with no chat) still meets the organization's ceiling on the mode it defaults to,
            // in the space its cap was read in: the personal space reads nothing, a space that could not be told is the lowest ceiling
            // without a read, and a failed read fails closed, as the thread mode's does.
            headless || modeThreadId === undefined ? readRunCeiling(ctx, runSpace, userId) : undefined,
        ]);
    const taskSelection = await taskSelectionRead;

    const { servers: connectorServers, signedOut: signedOutConnectors } = connectorRun;

    // Held at the ceiling. A headless run takes only `supervised` (nobody is there to widen anything), so only that ceiling moves it.
    const readMode = threadRead ? threadRead.mode : clampThreadMode(null, runCeiling);
    const threadMode = headless ? null : readMode;
    const maxThreadMode = threadRead?.ceiling ?? runCeiling;
    const effectiveUnattendedMode = runCeiling === "supervised" ? ("supervised" as const) : unattendedMode;

    const botToolSelection = runToolSelection?.selection ?? null;
    const extraBuiltIns = [...baseExtraBuiltIns, ...pullRequestTools, ...markTools, ...(snapshot ? [] : [ToolName.WaitForPerson]), ...ownerChatTools].filter(
        (name) => availableBuiltIns.has(name),
    );
    const builtInTools = withAdmittedBuiltIns(
        getToolsForModelAndMode(model, searchMode, extraBuiltIns.length > 0 ? { additionalTools: extraBuiltIns } : undefined, { autoMediaEnrichment }),
        admittedRun,
    );

    const savedUrls = (allMcpServers as MCPServerConfig[]).map((server) => server.url);
    // Addresses two saved servers share: a project's choice naming one keeps neither (it cannot name one server alone).
    const sharedKeys = sharedServerKeys(savedUrls);
    // `savedUrls` are the RUNNING user's; in a collaborator's run the owner's saved keys tell what an exclusion still names.
    const selectionOwner = { runs: runToolSelection?.ownerId === userId, serverKeys: runToolSelection?.ownerServerKeys ?? [] };
    // A server none of whose tools the bot could keep is not connected to: nothing is listed only to be dropped below. Judged by
    // the key its tools are matched by below, so a server that keeps none of them (`""`) is not connected to either.
    // Nor one the person left out of this project's chats (`projectChoice`): the same test decides which servers get a token below.
    // Nor one the owner turned off for this chat (`threadOff`): a connected app by its slug, a saved server by its name.
    // Nor one the task whose run this is leaves out (`taskSelection`), judged as the bot's own pick in its owner's run.
    const taskOwner = { runs: true, serverKeys: [] };
    const botMayKeep = (server: MCPServerConfig): boolean =>
        selectionMayKeepServer(taskSelection, selectionServerKey(taskSelection, server, savedUrls, taskOwner)) &&
        projectChoice.keepsServer(server, sharedKeys) &&
        threadOff.keepsServer(server) &&
        (!botToolSelection || selectionMayKeepServer(botToolSelection, selectionServerKey(botToolSelection, server, savedUrls, selectionOwner)));

    // Bearer tokens for servers the user signed in to. The FULL list, so a grant whose server was removed is recognised as
    // orphaned and revoked; a server the bot keeps nothing of gets no token, so its grant is never refreshed or marked.
    const servers = await withMcpServerGrants(ctx, userId, allMcpServers as MCPServerConfig[], { keep: botMayKeep, pruneOrphans: true }).catch(
        (error: unknown) => {
            toolsLogger.warn("[TOOLS] MCP server sign-ins unavailable:", error);

            return allMcpServers as MCPServerConfig[];
        },
    );
    let selectedServers = servers.filter((s) => s.enabled);

    if (snapshot) {
        selectedServers = selectedServers.filter((s) => snapshot.mcpServerNames.includes(s.name));
    } else if (mcpServerNames && mcpServerNames.length > 0) {
        selectedServers = selectedServers.filter((s) => mcpServerNames.includes(s.name));
    }

    // Connected connectors join AFTER the user's servers (a stable order, so a
    // resumed run derives the same runtime names). The composer's server pick
    // does not narrow them — their per-tool permissions do — but a snapshot does.
    selectedServers = [...selectedServers, ...(snapshot ? connectorServers.filter((s) => snapshot.mcpServerNames.includes(s.name)) : connectorServers)];
    selectedServers = selectedServers.filter((server) => botMayKeep(server));

    // The person's own servers this run would use and cannot: read once their grants were tried, as the connectors above.
    const signedOutServers = options.reportSignedOutConnectors === true ? await readSignedOutServers(ctx, userId, selectedServers) : [];

    const refusedServers = selectedServers.filter((server) => urlCarriesLogin(server.url)).map((server) => server.name);
    const noDevices: DeviceToolsResult = { descriptors: new Map(), tools: {} };
    const [mcpResult, deviceResult] = await Promise.all([
        // An outside agent's (public API) event mapping drops progress chunks, so its runs write none.
        getMCPTools(selectedServers, { progress: origin === "outside_agent" ? undefined : mcpProgress, task: taskMetaOf(chainSource, chainTaskRunId) }),
        // A device problem must never take the run down with it.
        // Below `auto` every device tool is removed by the cap, so the device round-trip is skipped.
        deviceThreadId === undefined || headless || origin === "outside_agent" || permissionCap !== "auto" || !selectionMayKeepDevices(botToolSelection)
            ? noDevices
            : buildDeviceTools(ctx, { impersonated, threadId: deviceThreadId, userId }).catch((error: unknown) => {
                  toolsLogger.warn("[TOOLS] Device tools unavailable:", error);

                  return noDevices;
              }),
    ]);

    // The servers are connected by now: a failed read of the files closes them before it fails the run.
    const [listed, offeredProcedures, offerReadDocument] = await Promise.all([
        Promise.resolve(instructions),
        Promise.resolve(procedures),
        // `readDocument` only where the chat holds a document with text; a snapshot rebuild keeps it as the paused run had it.
        threadHoldsDocumentText(ctx as ActionCtx, threadId, snapshot !== undefined),
    ]).catch(async (error: unknown) => {
        await closeMCPClients(mcpResult.clients);

        throw error;
    });
    let candidates: ToolSet = {
        ...builtInTools,
        ...mcpResult.tools,
        ...deviceResult.tools,
        // Last, so no server's tool of the same name takes its place.
        ...(listed && (listed.length > 0 || snapshot) && { [INSTRUCTION_READ_TOOL]: instructionReadTool(listed) }),
        ...(offerReadDocument && threadId !== undefined && { [READ_DOCUMENT_TOOL]: readDocumentTool(ctx as never, { threadId, userId }) }),
        ...(offeredProcedures &&
            threadId !== undefined &&
            (offeredProcedures.listed.length > 0 || snapshot) && {
                [PROCEDURE_READ_TOOL]: procedureReadTool(ctx as never, {
                    listed: offeredProcedures.listed,
                    scopes: offeredProcedures.scopes as ProcedureReadRun["scopes"],
                    threadId,
                    userId,
                }),
            }),
    };

    // `waitForPerson` only beside a computer that can leave a command running: without one there is nothing that could wait for the person.
    const deviceToolNames = new Set(Array.from(deviceResult.descriptors.values(), (descriptor) => descriptor.toolName));

    if (!deviceToolNames.has(SHELL_JOB_OUTPUT_TOOL)) {
        candidates = Object.fromEntries(Object.entries(candidates).filter(([name]) => name !== ToolName.WaitForPerson));
    }

    if (snapshot) {
        const allowed = new Set(snapshot.toolNames);

        candidates = Object.fromEntries(Object.entries(candidates).filter(([name]) => allowed.has(name)));
    }

    // A skill's disabled tools cover MCP tools too, so this runs on the merged set.
    if (skillTools?.disabledTools && skillTools.disabledTools.length > 0) {
        const disabled = new Set(skillTools.disabledTools);

        candidates = Object.fromEntries(Object.entries(candidates).filter(([name]) => !disabled.has(name)));
    }

    // The project's instruction files and the owner's learned procedures are the run's context, not a capability a bot picks: an
    // `allow` list naming other tools keeps them. An `exclude` naming the tool removes it (`bots/functions.ts` accepts both names),
    // and so does an empty `allow` list, no tools at all, which a selection that could not be read is too.
    const contextTools: ToolSet = Object.fromEntries(
        [INSTRUCTION_READ_TOOL, PROCEDURE_READ_TOOL, READ_DOCUMENT_TOOL].flatMap((name) =>
            Object.hasOwn(candidates, name) &&
            botToolSelection?.allow?.length !== 0 &&
            // A task's list is what its runs may use, whole: it keeps one of these only when it names it.
            selectionKeeps(taskSelection, name, undefined) &&
            !(botToolSelection?.exclude ?? []).includes(name)
                ? [[name, candidates[name]!]]
                : [],
        ),
    );

    // Where a server's or a device's tool came from, by the keys `selection` names it with.
    const originUnder =
        (selection: BotToolSelection | null, owner: { runs: boolean; serverKeys: ReadonlyArray<string> }) =>
        (name: string): ToolOrigin | undefined => {
            const mcp = mcpResult.descriptors.get(name);

            if (mcp) {
                // A server whose key cannot stand for it alone keeps none of its tools (`""`), as one that cannot be told from an excluded one.
                return { server: selectionServerKey(selection, mcp, savedUrls, owner), tool: mcp.toolName };
            }

            const device = deviceResult.descriptors.get(name);

            return device && { server: deviceServerKey(device.deviceId) ?? "", tool: device.toolName };
        };

    // The bot's own pick, by built-in name or `<server key>:tool` (`bots/tool-selectors.ts`: a server's stable key, so a rename
    // keeps its selectors matching); it only removes, so every rule below still applies. Then the task's, by the same rules.
    candidates = applyBotToolSelection(candidates, botToolSelection, originUnder(botToolSelection, selectionOwner));
    candidates = applyBotToolSelection(candidates, taskSelection, originUnder(taskSelection, taskOwner));

    candidates = { ...candidates, ...contextTools };

    // A teammate's access per connection (`connectors/access.ts`). A write tool its level does not allow is not offered to the
    // model at all, and a connection set to none offers nothing. Fails closed: when the settings cannot be read, no connector
    // tool is offered, never one the teammate may not use. The thread that governs the run is its own thread, or the one a group
    // participant's permissions come from. A run with neither has no teammate and keeps every tool.
    // Read only when a connector's tool is in the set, so a run without one makes no extra query.
    const accessThreadId = threadId ?? permissionModeThreadId;
    const hasConnectorTools = Object.keys(candidates).some((name) => mcpResult.descriptors.get(name)?.connectorSlug !== undefined);
    const connectorAccess =
        !hasConnectorTools || accessThreadId === undefined
            ? []
            : await ctx
                  .runQuery(internal.connectors.access.listThreadConnectorAccess, { threadId: accessThreadId as Id<"threads">, userId })
                  .catch((error: unknown) => {
                      toolsLogger.warn("[TOOLS] Teammate connector access unavailable:", error);

                      return null;
                  });

    candidates = Object.fromEntries(
        Object.entries(candidates).filter(([name]) => {
            const mcp = mcpResult.descriptors.get(name);

            if (!mcp?.connectorSlug) {
                return true;
            }

            if (connectorAccess === null) {
                return false;
            }

            return toolOfferedAt(levelOfConnection(connectorAccess, mcp.connectorSlug), mcp.annotations);
        }),
    );

    // A server counts as trusted by what it is (name AND url), so one whose url changed has lost it.
    const trusted = quickCheckOn
        ? new Set<string>(
              await ctx.runQuery(internal.chat.tool_permissions.getLowRiskTrustedServers, { userId }).catch((error: unknown) => {
                  toolsLogger.warn("[TOOLS] Trusted servers unavailable:", error);

                  return [];
              }),
          )
        : undefined;

    // Keyed from where the tool came from, never parsed back out of its name.
    const describe = (runtimeName: string): ToolDescriptor | undefined => {
        const device = deviceResult.descriptors.get(runtimeName);

        if (device) {
            return { key: toolPermissionKey("device", device.toolName, device.deviceId), source: "device" };
        }

        const mcp = mcpResult.descriptors.get(runtimeName);

        if (mcp?.connectorSlug) {
            return {
                annotations: mcp.annotations,
                key: toolPermissionKey("connector", mcp.toolName, mcp.connectorSlug),
                source: "connector",
                trustId: connectorTrustId(mcp.connectorSlug),
            };
        }

        return (
            mcp && {
                annotations: mcp.annotations,
                key: toolPermissionKey("mcp", mcp.toolName, mcp.permissionOwner ?? mcp.serverName),
                source: "mcp",
                ...(mcp.url !== undefined && { trustId: mcpTrustId(mcp.serverName, mcp.url) }),
            }
        );
    };

    // Built per run: the approvals it records belong to this run's tool calls.
    const quickCheck =
        quickCheckOn && threadId !== undefined
            ? createRunLowRiskCheck(ctx, { organizationId, threadId, untrustedContext: Promise.resolve(untrustedContext), userId })
            : undefined;

    const {
        removed,
        requiresApproval,
        tools: permissionedTools,
        unattendedSendOrPay,
    } = applyToolPermissions(candidates, describe, overrides as ToolPermissionOverrides, {
        ...(origin === "outside_agent" && { apiKeyOrigin: true }),
        headless,
        ...(headlessApproved && { headlessApproved: new Set(headlessApproved) }),
        ...(maxThreadMode && { maxThreadMode }),
        permissionCap,
        ...(quickCheck && { lowRiskCheck: quickCheck.check }),
        ...(trusted && { lowRiskTrusted: trusted }),
        ...(headlessCanAsk && { headlessCanAsk: true }),
        ...(headlessMayQuestion && { headlessMayQuestion: true }),
        ...(threadMode && { threadMode }),
        ...(effectiveUnattendedMode && { unattendedMode: effectiveUnattendedMode }),
        timedGrants,
    });

    // A connector, or a server the person added, whose grant goes bad mid-run waits for the person's sign-in (`connector-sign-in-pause.ts`): only a run that opted in,
    // never one nobody watches or an outside agent's.
    const connectorSignInCalls: ConnectorSignInCalls = {};
    const serversByConnector = new Map(selectedServers.flatMap((server) => (server.connectorSlug ? [[server.connectorSlug, server] as const] : [])));
    const permitted =
        !pauseForConnectorSignIn || headless || origin === "outside_agent"
            ? permissionedTools
            : withConnectorSignInPause(permissionedTools, {
                  calls: connectorSignInCalls,
                  connectorOf: (name) => {
                      const mcp = mcpResult.descriptors.get(name);

                      if (mcp?.connectorSlug !== undefined) {
                          const needsSignIn = serversByConnector.get(mcp.connectorSlug)?.oauth?.needsSignIn;

                          return needsSignIn && { needsSignIn, target: { slug: mcp.connectorSlug, source: "connector" } };
                      }

                      // The person's own server, found by the name it is saved under. A name two saved servers share, one switched off included, cannot
                      // say which one to sign in to: the answer would never be accepted (`isOwnServerSignedIn`), so nothing waits for it.
                      const serverName = mcp?.serverName;
                      const isUnique = (allMcpServers as MCPServerConfig[]).filter((server) => server.name === serverName).length === 1;
                      const server = isUnique ? selectedServers.find((candidate) => !candidate.connectorSlug && candidate.name === serverName) : undefined;

                      return server?.oauth?.needsSignIn && { needsSignIn: server.oauth.needsSignIn, target: { name: server.name, source: "server" } };
                  },
                  enabled: async () => await isFeatureFlagEnabled(CONNECTOR_SIGN_IN_FLAG, userId),
                  requiresApproval: new Set(requiresApproval),
              });

    // Beside the delegate tools of a run a person is in: a headless run never waits, so a child's queue cannot hold itself
    // up, and it follows whatever removed those tools (permissions, a cap, a bot, an API-key run).
    const waitTool: ToolSet =
        !headless && threadId !== undefined && (SUB_AGENT_TOOL_NAME in permitted || MESSAGE_WORKER_TOOL_NAME in permitted)
            ? { [WAIT_FOR_SUB_AGENTS_TOOL_NAME]: waitForSubAgentsTool(Date.now() + WAIT_FOR_SUB_AGENTS_BUDGET_MS) as ToolSet[string] }
            : {};
    const serverTools = new Map([...mcpResult.descriptors].map(([name, mcp]) => [name, mcp.connectorSlug ?? mcp.serverName] as const));
    const connectorTools = [...mcpResult.descriptors].flatMap(([name, mcp]) => (mcp.connectorSlug ? [name] : []));

    // Over the permitted tools only, so one the run may not use is never found.
    const offered = lean
        ? deferToCore(
              { ...permitted, ...waitTool },
              // What an invoked skill adds is named in its instructions, two readers in the run's context and the third in a cut document: all stay in sight.
              new Set([...LEAN_CORE_TOOLS, ...(skillTools?.additionalTools ?? []), INSTRUCTION_READ_TOOL, PROCEDURE_READ_TOOL, READ_DOCUMENT_TOOL]),
              serverTools,
              // A device's and a user's server's tools describe themselves; every other name and description is ours.
              new Set([
                  ...Object.keys(permitted).filter((name) => !serverTools.has(name) && !deviceResult.descriptors.has(name)),
                  ...connectorTools,
                  WAIT_FOR_SUB_AGENTS_TOOL_NAME,
              ]),
          )
        : await deferServerTools(permitted, serverTools, new Set(connectorTools));
    const { deferred } = offered;
    const tools: ToolSet = lean ? offered.tools : { ...offered.tools, ...waitTool };

    if (removed.length > 0 || requiresApproval.length > 0) {
        toolsLogger.debug(`[TOOLS] Permissions: ${removed.length} removed, ${requiresApproval.length} require approval`, { removed, requiresApproval });
    }

    const permissionKeys = Object.fromEntries(Object.keys(tools).map((name) => [name, describe(name)?.key ?? toolPermissionKey("builtin", name)]));
    const mcpLabels: McpToolLabels = {};
    const mcpToolFingerprints: Record<string, string> = {};

    for (const name of Object.keys(tools)) {
        const mcp = mcpResult.descriptors.get(name);

        if (mcp) {
            mcpLabels[name] = { serverName: mcp.serverName, toolName: mcp.toolName };

            if (mcp.fingerprint !== undefined) {
                mcpToolFingerprints[name] = mcp.fingerprint;
            }
        }

        // Shown like an MCP call, with the device's name as the "server".
        const device = deviceResult.descriptors.get(name);

        if (device) {
            mcpLabels[name] = { serverName: device.deviceName, toolName: device.toolName };
        }
    }

    // Kept beside the fingerprints: a name given in listing order can pass to another server's tool between a pause and its continuation.
    const mcpToolOrigins = Object.fromEntries(
        await Promise.all(
            Object.keys(tools).flatMap((name) => {
                const mcp = mcpResult.descriptors.get(name);

                return mcp ? [mcpToolOrigin(mcp).then((hash) => [name, hash] as const)] : [];
            }),
        ),
    );

    return {
        autoApprovals: quickCheck?.approvals ?? {},
        connectorSignInCalls,
        deferred,
        mcpClients: mcpResult.clients,
        mcpLabels,
        mcpServerNames: selectedServers.map((s) => s.name),
        mcpToolFingerprints,
        mcpToolOrigins,
        permissionKeys,
        ...(refusedServers.length > 0 && { refusedServers }),
        repeatable: Object.keys(tools).filter((name) => isSafeToRepeat(name, describe(name))),
        requiresApproval,
        ...(signedOutConnectors.length + signedOutServers.length > 0 && { signedOutConnectors: [...signedOutConnectors, ...signedOutServers] }),
        tools,
        unattendedSendOrPay: unattendedSendOrPay.map((name) => {
            const mcp = mcpResult.descriptors.get(name);

            // The server's and the tool's own names, which a third party writes: hidden characters out, and bounded.
            return stripHiddenText(mcp ? `${mcp.connectorSlug ?? mcp.serverName}: ${mcp.toolName}` : name).text.slice(0, 120);
        }),
    };
};

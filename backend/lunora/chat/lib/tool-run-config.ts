/**
 * The snapshot a run records when it pauses on tool-approval requests —
 * `toolApprovalRuns.config` in the schema, and the `config` argument of
 * `recordPendingToolApprovals` / `continueAfterToolApproval`. One validator for
 * all three, so the stored row and the procedure inputs cannot drift apart.
 *
 * Imported by `schema.ts`, so this module must stay free of runtime imports
 * beyond `lunorash/server`.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import { MAX_LENGTH } from "../../lib/validators";
import { vMeasuredRun } from "../../usage/run-features";
import { vGroupRunSnapshot } from "../group/validators";

export const vToolRunConfig = v.object({
    autoMediaEnrichment: v.boolean(),
    /**
     * Where a headless run that paused found its bot (`headless-run.ts`): the bot it named, else the thread it took the bot's mode
     * from. The continuation looks there again, so the bot's tool selection and mode hold for the rest of the run; a named bot
     * that is gone, or no longer the owner's, leaves it no tools. Absent (interactive, or older) = the bot of the run's thread.
     */
    botLookup: v.optional(v.object({ botId: v.optional(v.string().max(MAX_LENGTH.id)), threadId: v.optional(v.string().max(MAX_LENGTH.id)) })),
    /**
     * The task, trigger or eval whose sub-agent chain the paused child belongs to (`sub-agents/logic.ts:chainSourceKey`): the
     * continuation names it on what the child delegates, so the per-source limit holds after an answer. Absent on a snapshot
     * that predates it, or for a chat-started chain.
     */
    chainSource: v.optional(v.string().max(200)),
    /** The task round the paused child belongs to (`subAgentRuns.chainTaskRunId`), kept for its continuation. */
    chainTaskRunId: v.optional(v.string().max(MAX_LENGTH.id)),
    /**
     * A fresh-context headless run's own prompt order (`headless-run.ts`): its continuation reads the thread from there,
     * never the turns before it. Absent = the usual window.
     */
    contextFromOrder: v.optional(v.number()),
    /**
     * What started the run that paused, when it was not the user's own chat (an outside agent, or a trigger's or a messenger
     * reply's sub-agent, `headless-run.ts`): the continuation dispatches to workers as that origin did, not as the lead.
     * Absent means the lead.
     */
    dispatchOrigin: v.optional(v.union(v.literal("outside_agent"), v.literal("trigger"), v.literal("messenger"))),
    /**
     * Set when a group-chat participant paused: the continuation resumes that
     * participant, then the rest of the turn (`chat/group/run.ts`).
     */
    group: v.optional(vGroupRunSnapshot),
    /**
     * The built-ins whose `ask` a sub-agent child inherited an approval for (`sub-agents/execute.ts`): the parent's approved
     * delegation carries into its nested dispatch. The continuation of a paused child keeps them, so an answer does not ask
     * again for a nested dispatch. Absent on a snapshot that predates it, which reads as no inherited approval.
     */
    headlessApproved: v.optional(v.array(v.string())),
    /**
     * Whether the turn that paused is not the owner's own: sent by an admin acting as the owner or from a browser-extension
     * sign-in (as `/chat/start` recorded it), or answered from a session `callerSessionNotOwn` rejects. Absent (a run path
     * that records none, or an older snapshot) is not `false`: the continuation then gets no saved login.
     */
    impersonated: v.optional(v.boolean()),
    instructions: v.optional(v.string()),
    mcpServerNames: v.array(v.string()),
    /**
     * Runtime name -> fingerprint of each MCP tool the run offered (`mcp-tool-fingerprint.ts`). A continuation does not
     * run an approved call whose tool's fingerprint changed or is gone. Absent on a snapshot that predates it: no check.
     */
    mcpToolFingerprints: v.optional(v.record(v.string(), v.string())),
    /**
     * Runtime name -> origin of each MCP tool the run offered (`mcpToolOrigin`): which server's which tool the name stood
     * for. A continuation does not run an approved call whose name now stands for another. Absent on an older snapshot: no check.
     */
    mcpToolOrigins: v.optional(v.record(v.string(), v.string())),
    /** For product analytics (`usage/run-analytics.ts`): the part that ends the run reports all of it. Absent on a snapshot that predates it. */
    measured: v.optional(vMeasuredRun),
    /**
     * Set when the run that paused fed memory extraction (it extracted its own prompt
     * and steers at the pause). The continuation then extracts only what it adds: the
     * messages steered into it after the pause.
     */
    memory: v.optional(v.object({ botId: v.optional(v.string()) })),
    model: v.string(),
    /** The organization the paused run was started from, which caps its continuation when its thread has no stored one. */
    organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
    /**
     * The scopes the paused run listed learned procedures from and offered `procedure_read` over: the continuation lists them anew in
     * those scopes (both opt-ins and the chat checked again), never the scopes its thread is in by then. Absent: no such tool.
     */
    procedureScopes: v.optional(
        v.array(v.object({ botId: v.union(v.string().max(MAX_LENGTH.id), v.null()), projectId: v.union(v.string().max(MAX_LENGTH.id), v.null()) })),
    ),
    /**
     * The project whose `auto` rule files the paused run listed and offered `instruction_read` over: the continuation reads
     * that project's files anew, with its access check, never the project the thread is in by then. Also the project of a team
     * notes block in `instructions`, which the continuation checks against that project's notes. Absent: neither.
     */
    projectId: v.optional(v.string().max(MAX_LENGTH.id)),
    /**
     * The prompt row the paused run answered. The continuation's stream is keyed on the approval id, so this is
     * how a goal recognises the resumed run as its own round (`chat/goals/internal.ts#runPromptId`).
     */
    promptMessageId: v.optional(v.string()),
    reasoningEffort: v.optional(v.number()),
    /**
     * Names the reply this snapshot belongs to (the stream its first run wrote to), carried unchanged through every
     * pause and continuation. A `requestSecret` reference is stamped with it, so a reply that ends drops only its own
     * references and not those of another reply on the same thread. Absent on a snapshot that predates it.
     */
    replyKey: v.optional(v.string().max(MAX_LENGTH.id)),
    researchDepth: v.union(v.literal("speed"), v.literal("balanced"), v.literal("thorough")),
    searchMode: v.string(),
    shouldAutoContinue: v.boolean(),
    /**
     * Who started the turn that paused, when it is not necessarily the thread's owner (a write collaborator's
     * turn). The continuation runs as the owner, so this is what `setMcpServerSecret` checks before it spends
     * the owner's secret. Absent on a snapshot written before it existed, which reads as nobody.
     */
    startedBy: v.optional(v.string().max(MAX_LENGTH.id)),
    /**
     * A headless run's steps left of its budget when it paused (`headless-run.ts`): the continuation runs at most these, and
     * none at all when it is spent, so an answer never buys a fresh budget. Absent (interactive, or older) = a full budget.
     */
    stepsLeft: v.optional(v.number()),
    /**
     * Set when a sub-agent's child run paused (`sub-agents/execute.ts`): the continuation hands the run back to it
     * (`sub_agents.functions.resumeRunForAnswer`, then the run's end), so the result still reaches the parent once.
     */
    subAgentRunId: v.optional(v.id("subAgentRuns")),
    /**
     * One kind per piece of the paused run's system prompt (`chat/lib/system-context-kinds.ts`): the continuation runs on
     * `instructions`, the same text, so the saved-login verdict reads it from here. Absent = no answer, no login.
     */
    systemContext: v.optional(v.array(v.string().max(40)).max(32)),
    // The paused reply holds a teammate's message, or answered a row that did: the continuation stays latched (`run-latch.ts`).
    teammateSteered: v.optional(v.boolean()),
    toolNames: v.array(v.string()),
    /**
     * Runtime tool name -> stable permission key, taken from the tools as they
     * were built. "Always allow" writes the key found here; a row without it
     * (or without the tool) approves once and writes no preference.
     */
    toolPermissionKeys: v.optional(v.record(v.string(), v.string())),
    /**
     * The final system prompt carries retrieved knowledge, memories or project context. A continuation never reloads
     * that context, so the quick check for low-risk calls reads it from here; a row without it counts as `true`.
     */
    untrustedContext: v.optional(v.boolean()),
});

export type ToolRunConfig = Infer<typeof vToolRunConfig>;

/**
 * Who started a run, when that is not the person at the app (`outside_agent`: the public API's key). Such a run never gets more than
 * `ask` for its tools and no device tools, whatever the user's own overrides say (`resolveToolPermission`).
 */
export type RunOrigin = NonNullable<ToolRunConfig["dispatchOrigin"]>;

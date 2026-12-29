/**
 * One kind per piece `loadRunContext` puts on a run's system prompt, for the saved-login verdict
 * (`vault/site-login-turn.ts#SAFE_SYSTEM_CONTEXT`, an allowlist). Text an admin wrote while acting as the owner gets a
 * kind of its own (`…-impersonated`), which that list never holds, so the verdict refuses it by name. What `getAgent`
 * adds later (enabled skills, the agent and search modes) is named by {@link agentPromptKinds}; the run sets both on
 * its tool context (`setRunTurn`) and in a pause's snapshot.
 */
export type SystemContextPieces = {
    bot: { instructionsByImpersonator: boolean } | null;
    knowledge: boolean;
    /** The owner's learned procedures the run listed: text the assistant wrote from earlier chats. */
    learnedProcedures: boolean;
    /** One of them was edited from a sign-in not the owner's own (`learnedSkills.editedByImpersonator`): an admin's or an extension's. */
    learnedProceduresByOthers?: boolean;
    memories: boolean;
    /** One injected memory holds words not the owner's own (`memories.othersWroteAt`). */
    memoriesByOthers?: boolean;
    personalization: boolean;
    personalizationByImpersonator: boolean;
    project: boolean;
    /** The project's text was written by another member: its owner is not the run's user (an organization's project), or it has none. */
    projectByOthers?: boolean;
    /** The request's own instructions, or the thread's stored ones (which win). */
    systemPrompt: "request" | "thread" | undefined;
    /** The project's team notes: text its members wrote. */
    teamNotes?: boolean;
    /** The thread's own response language, free text anyone with write access to the thread may set. */
    threadLanguage: boolean;
};

export const systemContextKinds = (pieces: SystemContextPieces): string[] => {
    const kinds = ["instructions"];

    // Marked rows count whatever is left of them: a field an admin wrote may be blank now while another they wrote is not.
    if (pieces.personalizationByImpersonator) {
        kinds.push("personalization-impersonated");
    } else if (pieces.personalization) {
        kinds.push("personalization");
    }

    if (pieces.memories) {
        kinds.push(pieces.memoriesByOthers === true ? "memories-by-others" : "memories");
    }

    if (pieces.knowledge) {
        kinds.push("knowledge");
    }

    // Never on the saved-login allowlist: the notes were written by the assistant from chats that may have read outside text.
    if (pieces.learnedProcedures) {
        kinds.push(pieces.learnedProceduresByOthers === true ? "learned-procedures-by-others" : "learned-procedures");
    }

    // Its own kind: the project's context and rule files can be edited only by its owner, who may be another member of the organization.
    if (pieces.project) {
        kinds.push(pieces.projectByOthers === true ? "project-shared" : "project");
    }

    // Never on the saved-login allowlist: any member with write access may have written them.
    if (pieces.teamNotes) {
        kinds.push("team-notes");
    }

    if (pieces.bot) {
        kinds.push(pieces.bot.instructionsByImpersonator ? "teammate-impersonated" : "teammate");
    }

    if (pieces.threadLanguage) {
        kinds.push("thread-language");
    }

    if (pieces.systemPrompt) {
        kinds.push(`${pieces.systemPrompt}-instructions`);
    }

    return kinds;
};

/** Added to a run's prompt when a saved server was left out for its address (`execute.ts`). Fixed text: it names no server, so nothing stored reaches the prompt. */
export const REFUSED_SERVERS_NOTE =
    "CONTEXT: One or more of the user's saved MCP servers is not connected, so its tools are not available: its address carries a login (a username or password before the host), which is refused. If the user asks for those tools, tell them to move the login into a header in the MCP server settings.";

/** What `getAgent` (`get-agent.ts`) and the run around it add to the system prompt, beyond the context above. */
export type AgentPromptPieces = {
    /** Enabled skills: their names and descriptions, which their authors wrote (Level 1). */
    enabledSkills: boolean;
    /** A note that the prompt carries attached documents (`execute.ts`). */
    fileNote: boolean;
    /** The planner, knowledge and datasource modules (`AgentModeConfig`): our own text, no stored input. */
    hasAgentMode: boolean;
    /** The search mode's citation rules: our own text, chosen from a fixed list. */
    hasSearchMode: boolean;
    /** A note that a saved MCP server was not connected because its address carries a login: our own text, no server name. */
    refusedServers: boolean;
    /** An invoked skill's full instructions (Level 2). */
    skillInstructions: boolean;
    /** A listed or invoked skill's text may be another person's: not the person's own, shared with an organization, or edited by someone else. */
    skillsByOthers?: boolean;
    /** The complex-task prompt, which quotes the run's own prompt (`getComplexTaskPrompt`). */
    taskPlan: boolean;
};

/**
 * One kind per piece {@link AgentPromptPieces} names. Skill text refuses (`skills`, `skill-instructions`): its author may
 * be anyone the owner enabled it from, and no allowlist vouches for it. The modes are our own text; the task plan quotes
 * only the prompt, which the verdict checks as the owner's own typed row.
 */
export const agentPromptKinds = (pieces: AgentPromptPieces): string[] => [
    ...(pieces.hasAgentMode ? ["agent-mode"] : []),
    ...(pieces.hasSearchMode ? ["search-mode"] : []),
    ...(pieces.refusedServers ? ["refused-servers"] : []),
    ...(pieces.taskPlan ? ["task-plan"] : []),
    ...(pieces.enabledSkills ? ["skills"] : []),
    ...(pieces.skillInstructions ? ["skill-instructions"] : []),
    // Beside the kinds above, never in place of them: it is what marks the chat (`agent/others-words-mark.ts`).
    ...(pieces.skillsByOthers === true && (pieces.enabledSkills || pieces.skillInstructions) ? ["skills-by-others"] : []),
    ...(pieces.fileNote ? ["attached-documents"] : []),
];

/** The kind a resume runs with when its stored arguments name no kinds: no allowlist holds it, so the verdict refuses. */
export const UNRECORDED_SYSTEM_CONTEXT = "unrecorded";

/**
 * The kinds a run invocation runs with: what it built plus every kind its stored arguments recorded (`saved`), never
 * fewer. A resume (`resuming`) whose arguments recorded none adds {@link UNRECORDED_SYSTEM_CONTEXT}.
 */
export const resumedSystemContext = (built: ReadonlyArray<string>, saved: ReadonlyArray<string> | undefined, resuming: boolean): string[] => [
    ...new Set([...(saved ?? (resuming ? [UNRECORDED_SYSTEM_CONTEXT] : [])), ...built]),
];

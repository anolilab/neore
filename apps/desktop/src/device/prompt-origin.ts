/**
 * Who asked for a call, as its prompt says it. The tools that read the person's own files (`device-core/src/global_instructions.rs`,
 * `computer_skills.rs`) are started by their own click in the settings, never by the agent, so their prompt says so and
 * shows no thread title: a chat could give its thread any title.
 */
const SETTINGS_TOOLS: ReadonlyMap<string, string> = new Map([
    ["instructions_list", "a project's settings"],
    ["instructions_read", "a project's settings"],
    ["skills_list", "your skill settings"],
    ["skills_read", "your skill settings"],
]);

export const isSettingsRequest = (tool: string): boolean => SETTINGS_TOOLS.has(tool);

/** The prompt's line about where the call came from. */
export const promptOrigin = (tool: string, threadTitle: string): string => {
    const settings = SETTINGS_TOOLS.get(tool);

    if (settings !== undefined) {
        return `Requested from ${settings} in Neore, not by the agent.`;
    }

    return threadTitle ? `Requested by the agent in “${threadTitle}”.` : "Requested by the agent.";
};

/** The heading of a call's prompt. */
export const promptHeading = (tool: string, host: string | undefined): string => {
    if (tool === "instructions_list") {
        return "Check for global instruction files?";
    }

    if (tool === "instructions_read") {
        return "Send global instruction files to Neore?";
    }

    if (tool === "skills_list") {
        return "Tell Neore which skills are here?";
    }

    if (tool === "skills_read") {
        return "Send skills to Neore?";
    }

    return host === undefined ? `Allow “${tool}”?` : `Allow “${tool}” on ${host}?`;
};

import { cutText } from "@neore/ai/utils";

/**
 * A project that tells coding agents to run something by itself (hooks, MCP servers, helper commands, variables, plugins) and that the
 * person has not trusted: the core refuses the start (`device-core/src/project_settings.rs`, where the reasons are), on this computer and
 * on a server alike. This is what the main process makes of that refusal: the question, in a native dialog of its own words, and what a
 * chat elsewhere is told.
 */

/** How the core's refusal begins (`project_settings.rs#UNTRUSTED`, held to it by a test). A server's arrives inside a longer text. */
export const UNTRUSTED_PROJECT = "this project brings agent settings that can run programs without asking, and it is not trusted yet";

export const isUntrustedProject = (error: unknown): boolean => error instanceof Error && error.message.includes(UNTRUSTED_PROJECT);

/** The refusal of this computer's own core, word for word: only that one is asked about, never a text an agent printed that repeats it. */
export const isRefusedHere = (error: unknown): boolean => error instanceof Error && error.message.startsWith(`${UNTRUSTED_PROJECT}: `);

/** What a start asked for from elsewhere fails with. The names of the project's files stay on this computer. */
export const UNTRUSTED_FOR_CHAT = `${UNTRUSTED_PROJECT}. Open Neore on that computer, trust the project under Coding agents, and send the message again`;

/** The files the refusal names, as it words them; "" when it names none. */
export const refusedFiles = (error: unknown): string => {
    const message = error instanceof Error ? error.message : "";
    const start = message.indexOf(UNTRUSTED_PROJECT);

    return start === -1 ? "" : message.slice(start + UNTRUSTED_PROJECT.length).replace(LEADING, "").trim();
};

const LEADING = /^:/u;
/** What fits a dialog; the core bounds the list by number, not by length. */
const MAX_FILES_TEXT = 600;

export interface TrustQuestion {
    buttons: string[];
    cancelId: number;
    defaultId: number;
    detail: string;
    message: string;
    noLink: true;
    type: "warning";
}

/**
 * The question. `files` is the core's own list, `""` when it is not known (a server that is not connected). Cancel is the default, so a dialog that comes
 * up under somebody's typing trusts nothing.
 */
export const trustQuestion = (folder: string, files: string, server?: string): TrustQuestion => {
    const shown = files.length > MAX_FILES_TEXT ? `${cutText(files, MAX_FILES_TEXT)}…` : files;
    const where = server === undefined ? folder : `${folder} on ${server}`;

    return {
        buttons: ["Cancel", "Trust the project"],
        cancelId: 0,
        defaultId: 0,
        detail: [
            shown === ""
                ? "A project can tell coding agents to run programs by themselves: hooks, MCP servers, helper commands and plugins. Which files of this one do could not be looked up just now."
                : `These files tell coding agents to run programs by themselves (hooks, MCP servers, helper commands, plugins), or allow commands in advance:\n${shown}`,
            "They run with your rights and without asking you, as soon as an agent starts there. Trust the project only if you trust everyone who can change it.",
            "You are asked once for each project: later changes to these files are trusted too. You can take it back under Coding agents.",
        ].join("\n\n"),
        message: `Trust the agent settings of ${where}?`,
        noLink: true,
        type: "warning",
    };
};

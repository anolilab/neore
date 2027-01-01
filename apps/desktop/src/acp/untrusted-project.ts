import { cutText } from "@neore/ai/utils";

import { withTimeout } from "./with-timeout";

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

/**
 * What a project is beside what the person accepted of it, in the core's words (`acp_project_standing`): `none` has nothing that tells an agent to run something, and
 * `unknown` could not be looked at, or not all of it, or not in time.
 */
export type ProjectStanding = "changed" | "none" | "same" | "unknown" | "untrusted";

/** The ones that keep out what nobody typed. */
export type UnacceptedStanding = Exclude<ProjectStanding, "none" | "same">;

const STANDINGS: ReadonlySet<string> = new Set<ProjectStanding>(["changed", "none", "same", "unknown", "untrusted"]);

/** Reads the core's answer: whatever is no plain yes is not known to be what was accepted. */
export const projectStanding = async (asked: Promise<string>, log: (message: string) => void): Promise<ProjectStanding> => {
    try {
        const word = await withTimeout(asked, LOOK_MS, "the look at the project took too long");

        return STANDINGS.has(word) ? (word as ProjectStanding) : "unknown";
    } catch (error) {
        log(`[neore-desktop] a project could not be looked at: ${(error as Error).message}`);

        return "unknown";
    }
};

export const unaccepted = (standing: ProjectStanding): UnacceptedStanding | undefined => (standing === "none" || standing === "same" ? undefined : standing);

/** Longer than the core's own bound on a look (`acp_project.rs#BEFORE_WORK`), for a disk that does not answer it. */
export const LOOK_MS = 15_000;

/** What a chat and the caller read. */
export const UNACCEPTED_WORDS: Readonly<Record<UnacceptedStanding, string>> = {
    changed:
        "This project tells coding agents to run something, or allows it in advance, in files that you have not seen in the Neore window as they are now. Choose “Look again” for it under Coding agents there, then send again.",
    unknown:
        "Neore could not look at all the files of this project in which it can tell coding agents to run something, or not in time, so it does not know whether you trusted them as they are. Send again. If this stays, look at the project under Coding agents in the Neore window on the computer.",
    untrusted:
        "This project tells coding agents to run something, or allows it in advance, and you have not trusted it. Choose “Trust its agent settings” for it under Coding agents in the Neore window on the computer, then send again.",
};

/** A start that nobody at this computer watches found a project that is not what the person accepted of it: no agent works there. */
export class ProjectNotAcceptedError extends Error {
    public constructor(public readonly standing: UnacceptedStanding) {
        super(UNACCEPTED_WORDS[standing]);
        this.name = "ProjectNotAcceptedError";
    }
}

/** Behind a reply to `message` (`origin-prompts.ts#ORIGINS`), when the look after it did not find the project as the one before it did. */
export const wordsAfter = (standing: UnacceptedStanding, message: string): string =>
    (standing === "unknown"
        ? `Neore could not look at all of this project's agent settings after ${message}, so it does not know whether they changed meanwhile. It looks again before the next one.`
        : `While the agent worked on ${message}, files changed that tell coding agents in this project to run something, or allow it in advance. Look at the project under Coding agents in the Neore window on the computer: until then no such message goes to an agent there.`);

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

/** What a yes does not do in a project whose files the core could not all read. */
const NO_ORIGINS = "Not all of them could be read, or there are too many, so messages you did not type, such as those from an API key, stay out of this project.";

/**
 * The question. `files` is the core's own list, `""` when it is not known (a server that is not connected). `forOrigins`: a yes is also for what nobody typed, whose files
 * are kept, or could not all be read; unset where nothing of the kind may come.
 * Cancel is the default, so a dialog that comes up under somebody's typing trusts nothing.
 */
export const trustQuestion = (folder: string, files: string, { forOrigins, server }: { forOrigins?: "kept" | "unread"; server?: string } = {}): TrustQuestion => {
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
            ...forOrigins === undefined ? [] : ["That is so for what you type. A message you did not type, such as one from an API key, is refused after a change, until you choose “Look again” there."],
            ...forOrigins === "unread" ? [NO_ORIGINS] : [],
        ].join("\n\n"),
        message: `Trust the agent settings of ${where}?`,
        noLink: true,
        type: "warning",
    };
};

/** More names than this, and the person is told how many are left out: a dialog has no scroll bar everywhere. */
const MAX_NEWS = 25;

/** The question about a project that is trusted already: what is new or changed since. */
export const changesQuestion = (folder: string, news: ReadonlyArray<string>, isWhole: boolean): TrustQuestion => {
    const left = news.length - MAX_NEWS;

    return {
        buttons: ["Cancel", "Trust the changes"],
        cancelId: 0,
        defaultId: 0,
        detail: [
            "These files tell coding agents to run programs by themselves (hooks, MCP servers, helper commands, plugins), or allow commands in advance:",
            [...news.slice(0, MAX_NEWS), ...left > 0 ? [`and ${String(left)} more, which are not shown: look at the project's files yourself`] : []].join("\n"),
            "What you type already runs with them. If you trust them, messages you did not type, such as those from an API key, do too.",
            ...isWhole ? [] : [NO_ORIGINS],
        ].join("\n\n"),
        message: `${String(news.length)} agent ${news.length === 1 ? "setting is" : "settings are"} new or changed in ${folder} since you trusted it. Trust ${news.length === 1 ? "it" : "them"}?`,
        noLink: true,
        type: "warning",
    };
};

/** There is nothing to ask: what the person reads then. */
export const NOTHING_NEW = "Nothing that tells coding agents to run something is new or changed in this project since you trusted it.";

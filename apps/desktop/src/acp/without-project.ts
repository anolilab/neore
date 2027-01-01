import { isRecord } from "./child-updates";
import type { Handshake } from "./protocol";
import type { SpawnPlan } from "./types";

/**
 * Starts a coding agent in a project without the project's own settings: its hooks, MCP servers, helper commands, allowed tools, sub-agents, commands and plugins. For a
 * chat that nobody typed the start of: whatever the repository brings, and whatever a new version of the agent loads of it, nothing there runs unasked. What the person has in
 * their home folder still holds. Measured, with what such a chat goes without: `docs/agents/acp-key-chats.md`.
 */

/** What the core says of the folder (`device-core/src/project_settings/rules.rs#Alone`). */
export interface ProjectAlone {
    /** The project's rules that have something asked about, or forbid it: they are kept. */
    ask: string[];
    deny: string[];
    /** Every folder an agent there takes settings from. */
    folders: string[];
}

export interface WithoutProject {
    /** On top of the plan's environment. */
    env: Record<string, string>;
    /** Whether the agent that answered is one this was measured with, or a later version of it. Any other may have started with the project's settings. */
    isTakenBy: (agent: Pick<Handshake, "agentId" | "agentVersion">) => boolean;
    /** `_meta` of the request that opens or loads a session. */
    sessionMeta?: Record<string, unknown>;
}

interface Way {
    agentId: string;
    minVersion: string;
    /** Undefined when what the person set for the agent cannot be kept beside it. */
    settings: (project: ProjectAlone, env: Record<string, string>) => Pick<WithoutProject, "env" | "sessionMeta"> | undefined;
}

/** The adapter trusts the folder it works in unless a project entry says otherwise, and Codex loads the settings of a trusted project alone. */
const codexConfig = (folders: ReadonlyArray<string>, current: string | undefined): string | undefined => {
    let config: unknown;

    try {
        config = current === undefined ? {} : JSON.parse(current);
    } catch {
        return undefined;
    }

    if (!isRecord(config)) {
        return undefined;
    }

    // Entries of the person's own for other projects say nothing about this session. One written with dots would be laid over ours.
    const others = Object.entries(config).filter(([key]) => key !== "projects" && !key.startsWith("projects."));

    return JSON.stringify({
        ...Object.fromEntries(others),
        projects: Object.fromEntries(folders.map((folder) => [folder, { trust_level: "untrusted" }])),
    });
};

/** By the name of the package the agent is started from. */
const WAYS: ReadonlyMap<string, Way> = new Map<string, Way>([
    [
        "claude-agent-acp",
        {
            agentId: "@agentclientprotocol/claude-agent-acp",
            minVersion: "0.120.1",
            settings: ({ ask, deny }) => {
                return { env: {}, sessionMeta: { claudeCode: { options: { settings: { permissions: { ask, deny } }, settingSources: ["user"] } } } };
            },
        },
    ],
    [
        "codex-acp",
        {
            agentId: "@agentclientprotocol/codex-acp",
            minVersion: "2.18.0",
            settings: ({ folders }, env) => {
                const config = codexConfig(folders, env.CODEX_CONFIG);

                return config === undefined ? undefined : { env: { CODEX_CONFIG: config } };
            },
        },
    ],
]);

const SEPARATOR = /[/\\]/u;

/**
 * The names in a command line: each part of each path, without a package's version. A scope (`@owner`) is a name of its own. Not the core's word for which agent this is
 * (`acp.rs#program_of`): that one also goes by the agent's key and by a part of a name, and a wrapper it takes for the agent may not take these settings.
 */
const namesIn = (words: ReadonlyArray<string>): string[] =>
    words
        .flatMap((word) => word.split(SEPARATOR))
        .map((name) => {
            const version = name.indexOf("@", 1);

            return version === -1 ? name : name.slice(0, version);
        });

const VERSION = /^\d+\.\d+\.\d+/u;

export const isFrom = (version: string, min: string): boolean => VERSION.test(version) && version.localeCompare(min, "en", { numeric: true }) >= 0;

/** Undefined for an agent this is not known of: its start and its prompts are held to the project as the person trusted it (`untrusted-project.ts`). */
export const withoutProject = ({ args, command, env }: Pick<SpawnPlan, "args" | "command" | "env">, project: ProjectAlone): WithoutProject | undefined => {
    const way = namesIn([command, ...args])
        .map((name) => WAYS.get(name))
        .find((found) => found !== undefined);
    const settings = way?.settings(project, env);

    return way === undefined || settings === undefined
        ? undefined
        : { ...settings, isTakenBy: ({ agentId, agentVersion }) => agentId === way.agentId && isFrom(agentVersion, way.minVersion) };
};

/** In front of the first prompt of such a session, for the agent alone. */
export const WITHOUT_PROJECT_NOTE
    = "Neore started this session without this project's own agent settings, because a program sent the first message and not the person. The project's hooks, MCP servers, commands, sub-agents and permissions are not loaded, and its instructions may not be either. Before you begin, read CLAUDE.md, AGENTS.md and the instruction files they name in this project, where there are any, and follow them.";

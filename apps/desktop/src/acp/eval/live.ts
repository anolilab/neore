/**
 * The live arms: real agents the owner names in a JSON file. Nothing here knows any agent's command line, and nothing is
 * started by accident: the entry point asks for the file, a run budget and a cost budget before it spends anything.
 *
 * ```json
 * { "agents": [{ "id": "agent-one", "label": "Agent one", "command": "/path/to/agent", "args": ["--acp"], "envNames": ["SOME_API_KEY"] }] }
 * ```
 *
 * `envNames` lists variable NAMES; the values are read from this process's environment and handed to that agent only. A start
 * path must be one the host already trusts: use the command the registry install or the app's own registration produced.
 */
import { pickEnv } from "./env";
import type { EvalArm } from "./runner";
import { isStringArray } from "./tasks";

export interface LiveAgent {
    args: string[];
    command: string;
    /** Names of the environment variables the agent is given (its API key, for one). Values never appear in a file or a log. */
    envNames: string[];
    id: string;
    label?: string;
}

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/u;
/** What every agent gets besides its own variables: enough to find its tools and its own sign-in. */
const PASSED_THROUGH = ["PATH", "HOME", "USER", "LANG", "TMPDIR"];

export const parseLiveAgents = (text: string): LiveAgent[] => {
    const parsed = JSON.parse(text) as { agents?: unknown };

    if (!Array.isArray(parsed.agents) || parsed.agents.length === 0) {
        throw new Error('the agents file needs a non-empty "agents" list');
    }

    const seen = new Set<string>();

    return parsed.agents.map((entry: unknown) => {
        const agent = entry as Partial<LiveAgent>;

        if (typeof agent.id !== "string" || !ID.test(agent.id) || seen.has(agent.id)) {
            throw new Error("every agent needs a unique id of 1 to 40 characters from a-z, 0-9 and -");
        }

        seen.add(agent.id);

        if (typeof agent.command !== "string" || agent.command === "" || !isStringArray(agent.args ?? []) || !isStringArray(agent.envNames ?? [])) {
            throw new Error(`${agent.id}: command, args and envNames must be a string, a list of strings and a list of strings`);
        }

        return {
            args: agent.args ?? [],
            command: agent.command,
            envNames: agent.envNames ?? [],
            id: agent.id,
            ...(typeof agent.label === "string" && { label: agent.label }),
        };
    });
};

/** The arm for one agent. Fails now, before any run, when a named variable is not set. */
export const liveArm = (agent: LiveAgent, environment: NodeJS.ProcessEnv = process.env): EvalArm => {
    const missing = agent.envNames.filter((name) => (environment[name] ?? "") === "");

    if (missing.length > 0) {
        throw new Error(`${agent.id}: the environment variable ${missing.join(", ")} is not set`);
    }

    const env = pickEnv([...PASSED_THROUGH, ...agent.envNames], environment);

    return {
        id: agent.id,
        label: agent.label ?? agent.id,
        spawn: ({ workdir }) => {
            return { dispose: () => {}, plan: { args: agent.args, command: agent.command, cwd: workdir, env, scratch: false, secretNames: agent.envNames } };
        },
    };
};

/**
 * Starting `neore-host agent` and the handshake with it, for both faces of `neore code`: the line client (`run.ts`) and the
 * full-screen one (`tui/app.ts`). How the agent is started and where the keys go is decided here, once.
 */
import type { AcpConnection } from "./acp";
import { isRecord } from "./acp";
import type { AgentExit, AgentProcess, CodeHost } from "./process";
import { agentEnvironment } from "./process";

/**
 * How long an agent gets to end what it started after its input closed, before it is ended by force. It must be longer
 * than the agent's own wait for its tool commands to stop (`TOOL_STOP_WAIT`, 5 seconds, `agent/acp/turn.rs`).
 */
export const GRACE_MS = 8000;

/** After this long the agent declines a request nobody answered (`PERMISSION_TIMEOUT`, `agent/launch_policy.rs`), without telling the client. */
export const QUESTION_TIMEOUT_MS = 300_000;

/** What a start needs: the program, and the model keys for its first input line. */
export interface AgentStart {
    file: string;
    keys: Record<string, string>;
}

export const describeExit = (exit: AgentExit, file: string): string => {
    if (exit.error) {
        return `Could not start ${file}: ${exit.error.code ?? exit.error.message}.`;
    }

    return exit.signal ? `The agent was ended by ${exit.signal}.` : `The agent stopped (exit code ${String(exit.code)}).`;
};

/** Starts the agent on the launch folder. The keys are in neither its arguments nor its environment: `handshake` writes them. */
export const launchAgent = (
    host: CodeHost,
    env: NodeJS.ProcessEnv,
    file: string,
    output: { stderr: (text: string) => void; stdout: (text: string) => void },
): AgentProcess => host.startAgent(file, ["agent", "--root", host.cwd, "--secrets-stdin"], { cwd: host.cwd, env: agentEnvironment(env) }, output);

/** What the agent said it can do. */
export interface AgentFeatures {
    /** It saves sessions and can load one (`session/load`). */
    canLoad: boolean;
    /** The person can list and stop its background processes (`neore/processes`, `neore/stopProcess`). */
    hasProcesses: boolean;
}

/** Gives the agent its keys and opens the protocol. */
export const handshake = async (agent: AgentProcess, connection: AcpConnection, keys: Record<string, string>): Promise<AgentFeatures> => {
    // The keys are the first line, before any frame: the agent reads them there and nowhere else.
    agent.write(`${JSON.stringify(keys)}\n`);

    const answer = await connection.request("initialize", {
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "neore-cli", title: "Neore CLI" },
        protocolVersion: 1,
    });
    const initialized = isRecord(answer) ? answer : {};
    const version = initialized["protocolVersion"];

    if (version !== 1) {
        throw new Error(`The agent speaks ACP version ${String(version)}; this CLI speaks version 1.`);
    }

    const { _meta: meta, agentCapabilities: capabilities } = initialized;

    return { canLoad: isRecord(capabilities) && capabilities["loadSession"] === true, hasProcesses: isRecord(meta) && meta["neore/processes"] === true };
};

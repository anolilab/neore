/**
 * A computer's load warnings, sent with its heartbeat: three booleans signed by its Rust core under the `load` domain
 * (`packages/device-core/src/engine/load_report.rs`), and beside a memory or processor warning the coding agent session
 * that uses the most of it. Display only, for the owner's own screens: nothing here reaches an agent. A report that
 * cannot be trusted is read as no warning and never fails the heartbeat.
 */
import { isFreshTimestamp, parseSignedPayload, verifyDevicePayload } from "./signing";

export interface LoadWarnings {
    highCpu: boolean;
    lowDisk: boolean;
    lowMemory: boolean;
}

/** A coding agent session as the computer names it: its own id of it, the agent's name and MiB or percent. */
export interface ReportedLoadAgent {
    agentName: string;
    amount: number;
    sessionId: string;
    /** The start of the id of the turn it ran (`persistentStreams.hostTurnId`); unset for an idle session. */
    turn?: string;
}

export interface LoadReport {
    highCpuAgent?: ReportedLoadAgent;
    lowMemoryAgent?: ReportedLoadAgent;
    warnings: LoadWarnings;
}

export interface SignedLoadReport {
    payload: string;
    signature: string;
}

const SESSION_ID = /^[\w-]{1,80}$/u;
const TURN_REF = /^[\w-]{8}$/u;
/** A smaller share of the processor is not what keeps a computer busy. Desktops from before they applied this send it. */
const MIN_CPU_PERCENT = 10;
const MAX_AGENT_NAME = 40;
/** A petabyte in MiB: anything above is not a measurement. */
const MAX_MIB = 1024 ** 3;

/** One named agent of a report, `undefined` when it is not one: the warning then stays general. */
const readAgent = (value: unknown, unit: "mib" | "percent", { max, min }: { max: number; min: number }): ReportedLoadAgent | undefined => {
    const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
    const { agent, sessionId, turn } = record;
    const amount = record[unit];

    return typeof agent === "string" &&
        agent.length > 0 &&
        agent.length <= MAX_AGENT_NAME &&
        typeof sessionId === "string" &&
        SESSION_ID.test(sessionId) &&
        typeof amount === "number" &&
        Number.isSafeInteger(amount) &&
        amount >= min &&
        amount <= max
        ? { agentName: agent, amount, sessionId, ...(typeof turn === "string" && TURN_REF.test(turn) && { turn }) }
        : undefined;
};

/**
 * The warnings a report raises, `undefined` for none. The signature is checked only for a report that raises one, so a
 * healthy computer costs its heartbeat no key decryption; `secret` is read only then.
 */
export const readLoadWarnings = async (
    report: SignedLoadReport | undefined,
    { deviceId, now, secret, windowMs }: { deviceId: string; now: number; secret: () => Promise<string>; windowMs: number },
): Promise<LoadReport | undefined> => {
    if (report === undefined) {
        return undefined;
    }

    const parsed = parseSignedPayload(report.payload, "load", deviceId);

    if (!parsed || !isFreshTimestamp(parsed.issuedAt, now, windowMs)) {
        return undefined;
    }

    const warnings: LoadWarnings = { highCpu: parsed.highCpu === true, lowDisk: parsed.lowDisk === true, lowMemory: parsed.lowMemory === true };

    if (!warnings.highCpu && !warnings.lowDisk && !warnings.lowMemory) {
        return undefined;
    }

    try {
        if (!(await verifyDevicePayload(await secret(), "load", report.payload, report.signature))) {
            return undefined;
        }
    } catch {
        return undefined;
    }

    const highCpuAgent = warnings.highCpu ? readAgent(parsed.cpuAgent, "percent", { max: 100, min: MIN_CPU_PERCENT }) : undefined;
    const lowMemoryAgent = warnings.lowMemory ? readAgent(parsed.memoryAgent, "mib", { max: MAX_MIB, min: 1 }) : undefined;

    return { warnings, ...(highCpuAgent !== undefined && { highCpuAgent }), ...(lowMemoryAgent !== undefined && { lowMemoryAgent }) };
};

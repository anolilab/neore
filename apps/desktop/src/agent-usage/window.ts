/**
 * What Claude Code and Codex used on this computer in the five hours their plan's limit is counted over, for the Limits tab of the usage page
 * (capability `agent-usage-window`).
 *
 * The consent and the reading are the core's (`engine/agent_usage.rs`): while the switch or the tick of these two is off no log is opened, here or there. The page asks and names
 * nothing. It gets numbers, the price list's names of models and two times; nothing of it is kept in a file or sent to the backend.
 */
import type { AgentQuota, QuotaMeter } from "../acp/quota";
import type { AcpView } from "../acp/types";
import type { DeviceCore } from "../device/types";
import { keyOf, statusOf } from "./status";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const WINDOW_MS = 5 * HOUR_MS;
const WEEK_MS = 7 * 24 * HOUR_MS;

/** Shorter than the minute after which a page asks again: no page gets the same answer twice for a few milliseconds. */
const KEPT_MS = 50_000;

/** The agents with a plan of five hours, which have one tick (`claude_codex`). */
const PROGRAMS = ["claude", "codex"] as const;

type Program = (typeof PROGRAMS)[number];

/** The pool of the plan itself, as each agent names it (`claude-agent-acp` 0.119.2, `codex-acp` 2.17.0). The others are of single models, or of credits. */
const PLAN_POOL: Readonly<Record<Program, string>> = { claude: "plan", codex: "codex" };

interface UsedModel {
    /** Absent without a price for the model. */
    costMicrodollars?: number;
    model: string;
    tokens: number;
}

/** One agent's answer of the core. */
interface UsedInWindow {
    from: number;
    models: UsedModel[];
    to: number;
    unreadFiles: number;
    unreadLines: number;
}

export interface AgentWindowUse extends Pick<UsedInWindow, "from" | "models" | "to"> {
    agent: Program;
    /** The entries of the plans (`AgentQuota.id`) of this agent; none before it reported one. */
    ids: string[];
    /** Some of the logs could not be read: it may be more. */
    isPartial: boolean;
    /** The limit whose end the agent named, by its ids in the plans: the window is that limit's. Absent where the logs settled the window. */
    limit?: { id: string; meter: string; pool: string };
}

interface Plan extends Pick<AgentWindowUse, "ids" | "limit"> {
    program: Program;
    resetsAt?: number;
}

type Agent = Pick<AcpView["agents"][number], "key" | "program">;

interface AgentUsageWindowOptions {
    /** The agents registered on this computer. */
    agents: () => Agent[];
    core: Pick<DeviceCore, "agentUsageStatus" | "agentUsageWindows">;
    /** The pairing was removed from the account, or nobody can say whether it was: nothing is read. */
    isRemoved: () => boolean;
    /** The makers' price list, or undefined while there is none: every model would be nameless then. */
    prices: () => Promise<string | undefined>;
    /** What the agents said of their plans. */
    quotas: () => AgentQuota[];
}

const meterOver = (meters: QuotaMeter[], length: number): (QuotaMeter & { resetsAt: number }) | undefined =>
    meters.flatMap((meter) => (meter.windowMs === length && meter.resetsAt !== undefined ? [{ ...meter, resetsAt: meter.resetsAt }] : []))[0];

/** Whether registrations with these ends can be of one account. One that names no end while another does may be of any. */
const isOneAccount = (meters: ({ resetsAt: number } | undefined)[]): boolean => {
    const ends = meters.flatMap((meter) => (meter === undefined ? [] : [meter.resetsAt]));

    // Two reports of one end can be seconds apart.
    return ends.length === 0 || (ends.length === meters.length && Math.max(...ends) - Math.min(...ends) < MINUTE_MS);
};

export class AgentUsageWindow {
    /** The last reading, also for the other pages that ask meanwhile. One that failed is not kept. */
    private last: { answer: Promise<AgentWindowUse[]>; at: number; under: string } | undefined;

    public constructor(private readonly options: AgentUsageWindowOptions) {}

    /** What was used by each agent that used something, or a rejection with a fixed word (`busy` while the logs are read for the account). */
    public async read(): Promise<AgentWindowUse[]> {
        const under = this.switchedOn();

        if (under === undefined) {
            return [];
        }

        const last = this.last?.under === under && performance.now() - this.last.at < KEPT_MS ? this.last : { answer: this.count(), at: performance.now(), under };

        this.last = last;

        try {
            const answer = await last.answer;

            // Switched off or paired anew meanwhile.
            return this.switchedOn() === under ? answer : [];
        } catch (error) {
            if (this.last === last) {
                this.last = undefined;
            }

            throw error;
        }
    }

    /** Which switching on it is, or undefined while it is off. */
    private switchedOn(): string | undefined {
        const status = statusOf(this.options.core);

        return status.sources.claude_codex === undefined || this.options.isRemoved() ? undefined : keyOf(status, "claude_codex");
    }

    private async count(): Promise<AgentWindowUse[]> {
        const prices = await this.options.prices();

        if (prices === undefined) {
            throw new Error("no_prices");
        }

        const plans = this.plans();
        const asked = Object.fromEntries(plans.map(({ program, resetsAt }) => [program, { ...resetsAt !== undefined && { resetsAt } }]));
        const answer = JSON.parse(await this.options.core.agentUsageWindows(JSON.stringify({ ...asked, prices }))) as Record<Program, UsedInWindow | null>;

        return plans.flatMap(({ ids, limit, program }) => {
            const used = answer[program];

            if (used === null || used.models.length === 0) {
                return [];
            }

            const { from, models, to, unreadFiles, unreadLines } = used;

            return [{ agent: program, from, ids, isPartial: unreadFiles + unreadLines > 0, models, to, ...limit !== undefined && { limit } }];
        });
    }

    /**
     * The plan of each program on this computer. The logs of two accounts lie in the same folders and name neither, so a program is left out when its
     * registrations may be of more than one: their ends differ, or some name an end and others do not.
     */
    private plans(): Plan[] {
        const quotas = new Map(this.options.quotas().flatMap((quota) => (quota.place === undefined ? [[quota.agentKey, quota] as const] : [])));

        return PROGRAMS.flatMap((program) => {
            const own = this.options.agents().filter((agent) => agent.program === program).map(({ key }) => quotas.get(key));
            const meters = own.map((quota) => quota?.pools.find(({ id }) => id === PLAN_POOL[program])?.meters ?? []);
            const fiveHours = meters.map((some) => meterOver(some, WINDOW_MS));

            if (!isOneAccount(fiveHours) || !isOneAccount(meters.map((some) => meterOver(some, WEEK_MS)))) {
                return [];
            }

            const [named] = fiveHours;
            const [first] = own;
            const ids = own.flatMap((quota) => (quota === undefined ? [] : [quota.id]));

            return [{
                ids,
                program,
                ...named !== undefined && { resetsAt: named.resetsAt },
                ...named?.id !== undefined && first !== undefined && { limit: { id: first.id, meter: named.id, pool: PLAN_POOL[program] } },
            }];
        });
    }
}

/** The `neore:agent-usage-window` handler. */
export const createAgentUsageWindowHandler
    = <Event>(dependencies: { isTrusted: (event: Event) => boolean; read: () => Promise<AgentWindowUse[]> }) =>
        async (event: Event): Promise<AgentWindowUse[]> => {
            if (!dependencies.isTrusted(event)) {
                throw new Error("agent-usage-window: untrusted sender");
            }

            return await dependencies.read();
        };

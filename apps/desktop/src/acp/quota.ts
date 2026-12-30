/**
 * How much of each coding agent's own plan is used, and when it resets, as the agent last said (`quota/status_update`).
 *
 * The quota belongs to the agent's account (a Claude or ChatGPT plan), not to a chat, so it is kept per agent and per
 * computer the agent runs on. It stays on this computer: the site shows it in Usage settings (capability `agent-quotas`), and
 * nothing of it is sent to the backend. Neore reads no credential and asks no provider; an agent that never reports a quota
 * has no entry.
 *
 * The method is unstable in ACP (`@agentclientprotocol/sdk` 2.15.0, `QuotaStatusUpdateNotification`). `claude-agent-acp`
 * 0.119.2 and `codex-acp` 2.17.0 push the whole snapshot whenever it changes, through any open session.
 */
import { StateFile } from "../state-file";
import { isRecord } from "./child-updates";

export interface QuotaMeter {
    /** The agent's own name of it (`five_hour`), the same in each report. */
    id?: string;
    /** "5-hour limit", as the agent words it. */
    label?: string;
    /** Epoch ms. */
    resetsAt?: number;
    status?: "exceeded" | "ok" | "warning";
    /** 0 to 100. */
    usedPercent?: number;
    /** How long the window is that `resetsAt` ends. */
    windowMs?: number;
}

export interface QuotaPool {
    /** The agent's own name of it: `plan` for a Claude plan, `codex` for a ChatGPT one; a limit of a single model has another. */
    id?: string;
    label?: string;
    meters: QuotaMeter[];
}

export interface AgentQuota {
    agentKey: string;
    agentLabel: string;
    /** When the agent said so, epoch ms. */
    at: number;
    /** Tells the same agent on two computers apart. */
    id: string;
    /** The server the agent runs on; absent on this computer. */
    place?: string;
    pools: QuotaPool[];
}

/** Who a report is about. `placeId` tells the same agent on two computers apart. */
export type QuotaSource = Pick<AgentQuota, "agentKey" | "agentLabel" | "place"> & { placeId?: string };

export const QUOTA_FILE = "agent-quotas.json";

const MAX_POOLS = 8;
const MAX_METERS = 8;
const MAX_LABEL = 80;

/** A window no agent named a reset time for is dropped after this long: nothing would ever say it is over. */
const UNDATED_TTL_MS = 24 * 60 * 60 * 1000;

const STATUSES: ReadonlyArray<unknown> = ["exceeded", "ok", "warning"] satisfies QuotaMeter["status"][];

const isStatus = (value: unknown): value is NonNullable<QuotaMeter["status"]> => STATUSES.includes(value);

const labelOf = (value: unknown, scrub: (text: string) => string): { label?: string } => {
    // Longer than any label an agent writes: not read, so a huge string is never scrubbed.
    const label = typeof value === "string" && value.length <= MAX_LABEL ? scrub(value).trim() : "";

    return label === "" ? {} : { label };
};

const ID = /^[\w.:-]{1,80}$/u;

/** One that is not plain, or that holds a secret, is left out. */
const idIn = (value: unknown, scrub: (text: string) => string): { id?: string } =>
    (typeof value === "string" && ID.test(value) && scrub(value) === value ? { id: value } : {});

const MINUTE_MS = 60_000;

/** The lengths the agents send, as ISO 8601: `PT5H`, `PT90M`, `P7D`. A month has no fixed length and is not read. */
const WINDOW_RE = /^P(?:(\d{1,4})D|T(\d{1,4})H|T(\d{1,5})M)$/u;

const windowMsOf = (value: unknown): number | undefined => {
    const [, days, hours, minutes] = (typeof value === "string" && WINDOW_RE.exec(value)) || [];
    const length = (Number(days ?? 0) * 24 * 60 + Number(hours ?? 0) * 60 + Number(minutes ?? 0)) * MINUTE_MS;

    return length > 0 ? length : undefined;
};

const meterOf = (value: unknown, scrub: (text: string) => string): QuotaMeter[] => {
    if (!isRecord(value)) {
        return [];
    }

    const { limit, status, used } = value;
    const measured = typeof used === "number" && typeof limit === "number" && limit > 0 ? (used / limit) * 100 : undefined;
    const usedPercent = typeof value.usedPercent === "number" ? value.usedPercent : measured;
    const windowMs = windowMsOf(value.window);
    const resetsAt = typeof value.resetsAt === "string" ? Date.parse(value.resetsAt) : NaN;
    const meter: QuotaMeter = {
        ...idIn(value.meterId, scrub),
        ...labelOf(value.label, scrub),
        ...(Number.isSafeInteger(resetsAt) && resetsAt > 0 && { resetsAt }),
        ...(isStatus(status) && { status }),
        ...(usedPercent !== undefined && Number.isFinite(usedPercent) && { usedPercent: Math.min(100, Math.max(0, usedPercent)) }),
        ...(windowMs !== undefined && { windowMs }),
    };

    // A meter that says neither how much nor whether it is full tells the person nothing.
    return meter.usedPercent === undefined && meter.status === undefined ? [] : [meter];
};

/** The snapshot a `quota/status_update` carries, or undefined for one that is not a snapshot. Pools without a usable meter are left out. */
export const quotaPoolsOf = (params: unknown, scrub: (text: string) => string): QuotaPool[] | undefined => {
    if (!isRecord(params) || !Array.isArray(params.pools)) {
        return undefined;
    }

    return params.pools.slice(0, MAX_POOLS).flatMap((pool: unknown) => {
        const meters = isRecord(pool) && Array.isArray(pool.meters) ? pool.meters.slice(0, MAX_METERS).flatMap((meter: unknown) => meterOf(meter, scrub)) : [];

        return isRecord(pool) && meters.length > 0 ? [{ ...idIn(pool.poolId, scrub), ...labelOf(pool.label, scrub), meters }] : [];
    });
};

/** A window that has reset says nothing about the one after it. */
const isCurrent = (meter: QuotaMeter, at: number, now: number): boolean => (meter.resetsAt ?? at + UNDATED_TTL_MS) > now;

const current = (quota: AgentQuota, now: number): AgentQuota | undefined => {
    const pools = quota.pools
        .map((pool) => {
            return { ...pool, meters: pool.meters.filter((meter) => isCurrent(meter, quota.at, now)) };
        })
        .filter((pool) => pool.meters.length > 0);

    return pools.length === 0 ? undefined : { ...quota, pools };
};

const isId = (value: unknown): boolean => value === undefined || (typeof value === "string" && ID.test(value));

const isMeter = (value: unknown): boolean =>
    isRecord(value)
    && isId(value.id)
    && (value.usedPercent === undefined || typeof value.usedPercent === "number")
    && (value.resetsAt === undefined || typeof value.resetsAt === "number")
    && (value.windowMs === undefined || typeof value.windowMs === "number")
    && (value.status === undefined || isStatus(value.status));

const isStored = (value: unknown): value is [string, AgentQuota] =>
    Array.isArray(value)
    && typeof value[0] === "string"
    && isRecord(value[1])
    && typeof value[1].agentKey === "string"
    && typeof value[1].agentLabel === "string"
    && typeof value[1].at === "number"
    && Array.isArray(value[1].pools)
    && value[1].pools.every((pool: unknown) => isRecord(pool) && isId(pool.id) && Array.isArray(pool.meters) && pool.meters.every((meter: unknown) => isMeter(meter)));

const idOf = (placeId: string | undefined, agentKey: string): string => JSON.stringify([placeId ?? null, agentKey]);

/** The id of an agent of this computer. */
export const localQuotaId = (agentKey: string): string => idOf(undefined, agentKey);

const isListed = (id: string, servers: ReadonlySet<string>): boolean => {
    const [placeId] = JSON.parse(id) as [string | null, string];

    return placeId === null || servers.has(placeId);
};

export class AgentQuotas {
    private readonly byAgent: Map<string, AgentQuota>;

    private readonly file: StateFile;

    public constructor(private readonly options: { file: string; log: (message: string) => void; now?: () => number }) {
        this.file = new StateFile(options.file);
        this.byAgent = new Map(this.read());
    }

    /** Takes in what an agent reported. An empty snapshot is a report too: the agent then holds no quota to show. */
    public note(source: QuotaSource, pools: QuotaPool[]): void {
        const { placeId, ...agent } = source;

        const id = idOf(placeId, agent.agentKey);
        const changed = JSON.stringify(this.byAgent.get(id)?.pools) !== JSON.stringify(pools);

        this.byAgent.set(id, { ...agent, at: this.now(), id, pools });

        // Every open session of an agent pushes the same snapshot: only a new one is worth a write.
        if (changed) {
            this.write();
        }
    }

    /** The agent signed in or out on this computer: what it reported was another account's. */
    public forget(agentKey: string): void {
        if (this.byAgent.delete(idOf(undefined, agentKey))) {
            this.write();
        }
    }

    /** This computer is paired with no account any more: the next one must not read what was used under the last. */
    public clear(): void {
        this.byAgent.clear();
        this.write();
    }

    /** What is still true now, by the agent's name. `servers` are the ones still paired: a removed one is not listed. */
    public list(servers: ReadonlySet<string> = new Set()): AgentQuota[] {
        const now = this.now();

        return Array.from(this.byAgent.values(), (quota) => (isListed(quota.id, servers) ? current(quota, now) : undefined))
            .filter((quota) => quota !== undefined)
            .toSorted((a, b) => a.agentLabel.localeCompare(b.agentLabel));
    }

    private now(): number {
        return (this.options.now ?? Date.now)();
    }

    private read(): [string, AgentQuota][] {
        try {
            const stored: unknown = JSON.parse(this.file.text ?? "[]");

            return Array.isArray(stored) ? stored.filter((entry) => isStored(entry)) : [];
        } catch {
            // A torn one: the agents report again at their next turn. A file that cannot be read is left as it is (`StateFile`).
            return [];
        }
    }

    private write(): void {
        try {
            this.file.write(JSON.stringify([...this.byAgent]));
        } catch (error) {
            // Kept in memory: only a restart loses it.
            this.options.log(`agent quotas: not saved (${error instanceof Error ? error.name : "unknown"})`);
        }
    }
}

/** The `neore:agent-quotas` handler: this computer's agents and what is left of their plans. */
export const createAgentQuotasHandler
    = <Event>(dependencies: { isTrusted: (event: Event) => boolean; list: () => AgentQuota[] }) =>
        (event: Event): AgentQuota[] => {
            if (!dependencies.isTrusted(event)) {
                throw new Error("agent-quotas: untrusted sender");
            }

            return dependencies.list();
        };

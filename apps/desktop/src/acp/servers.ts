/**
 * The coding agents on the servers this computer speaks for (ssh-environments.md §7, S7).
 *
 * Each server is a device of its own on the backend, so it gets a runtime of its own: a session manager whose agents
 * are started on the server (`remote-process.ts`), a poster that signs the turn output with THAT server's secret in
 * the Rust core (a post is signed only for the device it names), and the early-send hold. All of it is the code the
 * computer's own agents use; only where the process runs, whose secret signs and which folder is meant differ.
 *
 * What a server's agent does not get: the computer's own files. Its folder is a path on the server, so the changes of
 * a turn (read from disk) and the images a reply refers to (read from the approved folder) are not collected for it.
 */
import { readdir } from "node:fs/promises";
import path from "node:path";

import type { SleepLock } from "../keep-awake";
import { isFirstPartyAgent } from "./agent-platform";
import type { EstimateSource, TurnTokens } from "./cost-estimate";
import { EarlySends, SERVER_REMOVED } from "./early-sends";
import { gatewayRequests, GatewayTokens } from "./gateway-token";
import type { RunningTurn } from "./ingest";
import { HostPoster } from "./ingest";
import { AcpManager } from "./manager";
import { ORIGINS } from "./origin-prompts";
import type { PermissionGate } from "./permission";
import type { QuestionGate } from "./question";
import type { QuotaPool, QuotaSource } from "./quota";
import type { RemoteAgents } from "./remote-process";
import type { RemovedDevices } from "./removed-devices";
import type { AcpView, SpawnPlan } from "./types";
import { UNTRUSTED_PROJECT } from "./untrusted-project";

/** What the runtime needs to know of a server, read from the core when asked (the person edits it in the local window). */
export interface ServerRecord {
    acpAgents: AcpView["agents"];
    acpConsents: AcpView["consents"];
    /** The approved folders, by id, whose project's own agent settings the person trusts. */
    acpTrustedProjects: string[];
    deviceId: string;
    name: string;
}

export interface ServerAgentsOptions {
    appVersion: string;
    backendOrigin: () => URL;
    /** Whether the person's switch for account guidance is on right now for this server. */
    contextAllowed: (deviceId: string) => boolean;
    /** The server's agents, as the core lists them; the plan is the core's `acpHostSpawnPlan`. */
    core: {
        acpHostSpawnPlan: (deviceId: string, agentKey: string, folder: string) => string;
        /** Checks the server's host binary for Neore's own agent; it runs ssh, so it is awaited before the (synchronous) start. */
        hostAgentCheckAsync: (deviceId: string, agentKey: string, folder: string) => Promise<string>;
        /** The files of an approved folder that tell coding agents to run something, as the server finds them now. */
        hostProjectSettings: (deviceId: string, folderId: string) => Promise<string>;
        removalNoticeHolds: (deviceId: string, payload: string, signature: string) => boolean;
        signTurn: (payload: string) => string;
    };
    /** Counts what a prompt took, or that nobody can say, for an agent that names no cost (`cost-estimate.ts`). */
    estimateCost?: (source: EstimateSource, turns: TurnTokens[] | undefined) => Promise<number | undefined>;
    fetch?: typeof fetch;
    /** A command's receipt can leave the log (`commands.ts`); `strict` throws a failed write. */
    finished: (callId: string, strict?: boolean) => Promise<void> | void;
    gate: PermissionGate;
    /** The gateway's address, a build constant (`site.ts#gatewayOrigin`); absent: no server session asks for a gateway token. */
    gatewayUrl?: string;
    /** The epoch of the consent for account guidance of a server, as it stands now (what a held message is judged against as its session opens). */
    guidanceEpoch?: (deviceId: string) => number;
    /** Whether the account removed the computer itself, and its servers with it. */
    isComputerRemoved: () => boolean | "unknown";
    log?: (message: string) => void;
    onChange: () => void;
    /** Told what an agent on a server says is used of its account's plan (`quota.ts`). */
    onQuota?: (source: QuotaSource, pools: QuotaPool[]) => void;
    /** The account removed a server, and its agents are being stopped. */
    onRemoved?: () => void;
    /** A session of Neore's own agent is open on a server, with the id of the record the agent saves there. */
    onSavedSession?: (deviceId: string, nativeSessionId: string) => void;
    /** Where the form questions of agents on a server are asked (`question.ts`). Without it no session offers the capability. */
    questions?: QuestionGate;
    remote: RemoteAgents;
    /** The devices the account removed on the web, kept over a restart. */
    removed: RemovedDevices;
    /** The paired servers. */
    servers: () => ServerRecord[];
    /** Resolves once every withdrawn send's receipt is out of the command log, and rejects while one still is not (`commands.ts`). */
    settleRevocations?: () => Promise<void>;
    /** The one sleep lock the computer's managers share (`keep-awake.ts`): a server's turn keeps the computer awake too. */
    sleepLock?: SleepLock;
    /** Where the posters keep the turns that are running. */
    userData: string;
}

/** How long a removed server's last posts (the ends of its live turns) get to reach the backend. */
const REMOVAL_FLUSH_MS = 5000;
const REMOVAL_POLL_MS = 25;

/** The file one server's poster keeps its running turns in; undefined for any other file name. */
const STATE_FILE = /^acp-host-turns-(.{1,64})\.json$/;

/** The turns a server's previous run left running, and the poster that ends them. */
export interface Leftovers {
    poster: HostPoster;
    turns: RunningTurn[];
}

export interface ServerRuntime {
    acp: AcpManager;
    early: EarlySends;
    poster: HostPoster;
}

export class ServerAgents {
    private readonly runtimes = new Map<string, ServerRuntime>();

    /** Servers whose removal is under way: no command may start a turn on them until the runtime is gone. */
    private readonly removing = new Set<string>();

    /** The removal of each server that is under way: an overlapping call joins it instead of running a second one. */
    private readonly removals = new Map<string, Promise<void>>();

    /** Servers a removal or an unpair holds from its first step to its last (`hold`): no command may start a turn on them meanwhile. */
    private readonly held = new Set<string>();

    public constructor(private readonly options: ServerAgentsOptions) {}

    /** The runtime of a paired server; throws for any other device, so no command can conjure one. */
    public get(deviceId: string): ServerRuntime {
        if (this.removing.has(deviceId) || this.held.has(deviceId)) {
            throw new Error("that server is being removed");
        }

        const existing = this.runtimes.get(deviceId);

        if (existing !== undefined) {
            return existing;
        }

        if (this.options.servers().every((server) => server.deviceId !== deviceId)) {
            throw new Error("that server is not paired with this computer");
        }

        const runtime = this.create(deviceId);

        this.runtimes.set(deviceId, runtime);

        return runtime;
    }

    /**
     * Refuses every command for these servers (all the paired ones when none is named) until the returned function is called: a removal
     * or an unpair holds them across all its steps, the end of the sessions, the delete of their saved records and the core's forgetting of
     * the server. `remove` lifts its own guard once the runtime is gone, and a start accepted after that would write a record the delete
     * did not see. The caller releases on success and on failure, so the servers work as before when the removal does not happen.
     */
    public hold(deviceIds: ReadonlyArray<string> = this.options.servers().map((server) => server.deviceId)): () => void {
        for (const deviceId of deviceIds) {
            this.held.add(deviceId);
        }

        return () => {
            for (const deviceId of deviceIds) {
                this.held.delete(deviceId);
            }
        };
    }

    /** Whether `deviceId` is one of this computer's servers. */
    public isServer(deviceId: string): boolean {
        return this.options.servers().some((server) => server.deviceId === deviceId);
    }

    /**
     * The poster that ends a held turn of a server. While the server is being removed, the runtime's poster carries the end:
     * the removal flushes it before stopping. Otherwise it is the server's poster as any command gets it, which builds the
     * runtime after a restart.
     */
    public posterForEnd(deviceId: string): HostPoster {
        const runtime = this.runtimes.get(deviceId);

        if (runtime !== undefined && this.removing.has(deviceId)) {
            return runtime.poster;
        }

        return this.get(deviceId).poster;
    }

    /** Fails the messages held with account guidance for a server whose switch went off; a server with no runtime holds none, and none is built. */
    public async withdrawContext(deviceId: string, reason: string): Promise<void> {
        await this.runtimes.get(deviceId)?.early.withdrawContext(reason);
    }

    /** Fails the messages held with account guidance on every server that has a runtime (a pairing resets each server's switch). */
    public async withdrawAllContext(reason: string): Promise<void> {
        await Promise.all(Array.from(this.runtimes.values(), async (runtime) => await runtime.early.withdrawContext(reason)));
    }

    /** Ends the open sessions of Neore's own agent on a server whose shell settings changed: the host built each one's policy when it started. */
    public async closeFirstParty(deviceId: string): Promise<void> {
        const agents = this.options.servers().find((candidate) => candidate.deviceId === deviceId)?.acpAgents ?? [];

        await this.runtimes.get(deviceId)?.acp.closeFirstParty({ agents });
    }

    /** Ends the sessions the person's approvals for a server no longer cover. */
    public async closeUnapproved(deviceId: string, view: Pick<AcpView, "agents" | "consents">): Promise<void> {
        await this.runtimes.get(deviceId)?.acp.closeUnapproved(view);
    }

    /**
     * Forgets a server whose secret is about to go: its sessions end through the normal path, so each live turn posts its
     * end and the backend closes its stream, and the runtime waits for those posts (the core signs them with the server's
     * secret, which is deleted right after). Call BEFORE the core removes the server. An end that cannot reach the
     * backend in time stays in the server's file, which nothing reads once the server is gone.
     */
    public remove(deviceId: string): Promise<void> {
        const inFlight = this.removals.get(deviceId);

        if (inFlight !== undefined) {
            return inFlight;
        }

        const removal = this.runRemoval(deviceId);

        this.removals.set(deviceId, removal);

        return removal;
    }

    /** Whether the account removed this server while the person still has it here: by itself, or with the computer that holds it. */
    public isRemoved(deviceId: string): boolean | "unknown" {
        return this.options.removed.standing(deviceId) || this.options.isComputerRemoved();
    }

    /** Ends and forgets every server with a runtime: the computer is being unpaired. */
    public async removeAll(): Promise<void> {
        await Promise.all(Array.from(this.runtimes.keys(), async (deviceId) => this.remove(deviceId)));
    }

    /**
     * Reads, from disk, the turns a previous run left running on each server. Read BEFORE anything that opens a channel (the
     * replay of held commands does): the first channel rewrites the server's file, and the turns it held would be lost.
     */
    public async readLeftovers(): Promise<Leftovers[]> {
        let names: string[];

        try {
            names = await readdir(this.options.userData);
        } catch {
            return [];
        }

        const ids = names.flatMap((name) => {
            const deviceId = STATE_FILE.exec(name)?.[1];

            return deviceId !== undefined && this.isServer(deviceId) ? [deviceId] : [];
        });

        return await Promise.all(ids.map(async (deviceId) => {
            const { poster } = this.get(deviceId);

            try {
                return { poster, turns: await poster.readLeftovers() };
            } catch (error) {
                this.options.log?.(`[acp-host] a server's unfinished turns could not be read: ${(error as Error).message}`);

                return { poster, turns: [] };
            }
        }));
    }

    /** Ends what a previous run left on a server, its turns and its sessions (`HostPoster.recover`), whether or not an agent is started this time. */
    public async recover(read: Leftovers[]): Promise<void> {
        await Promise.all(read.map(async ({ poster, turns }) => {
            try {
                await poster.recover(turns);
            } catch (error) {
                this.options.log?.(`[acp-host] a server's unfinished turns could not be ended: ${(error as Error).message}`);
            }
        }));
    }

    /**
     * Ends the sessions the person's approvals no longer cover, for every server with a runtime. The variables for all agents
     * reach a server's agents too, so a change of those can take approvals away from servers as well.
     */
    public async reviewApprovals(): Promise<void> {
        if (this.runtimes.size === 0) {
            return;
        }

        const servers = this.options.servers();

        await Promise.all(Array.from(this.runtimes, async ([deviceId, runtime]) => {
            const record = servers.find((candidate) => candidate.deviceId === deviceId);

            await runtime.acp.closeUnapproved({ agents: record?.acpAgents ?? [], consents: record?.acpConsents ?? [] });
        }));
    }

    /** Whether a server's session is working, or a message waits for one to open. */
    public isWorking(): boolean {
        for (const runtime of this.runtimes.values()) {
            if (runtime.acp.isWorking() || runtime.early.waiting) {
                return true;
            }
        }

        return false;
    }

    /** Synchronous: the app is quitting, and an agent left on a server would outlive it until the connection drops. */
    public killAll(): void {
        for (const runtime of this.runtimes.values()) {
            runtime.acp.killAll();
        }
    }

    public stop(): void {
        for (const runtime of this.runtimes.values()) {
            runtime.poster.stop();
        }
    }

    /** Resolves once the running-turns file of every server with a runtime is written. Builds no runtime. */
    public async persisted(): Promise<void> {
        await Promise.all(Array.from(this.runtimes.values(), async (runtime) => await runtime.poster.persisted()));
    }

    private async runRemoval(deviceId: string): Promise<void> {
        try {
            await this.drop(deviceId);
        } finally {
            this.removals.delete(deviceId);
        }
    }

    /** One removal of a server: `remove` runs it once and joins it while it is under way. */
    private async drop(deviceId: string): Promise<void> {
        const runtime = this.runtimes.get(deviceId);

        if (runtime === undefined) {
            return;
        }

        // Before the first wait: a start that resumes while the sessions close must already be refused, or it spawns outside the sweep.
        runtime.acp.refuse();
        this.removing.add(deviceId);

        try {
            // A held send's signed envelope carries the guidance: it leaves the command log (and its turn fails once) before the
            // runtime is dropped, and a log that cannot be written keeps the server, so nothing is left on disk for a server that is gone.
            await runtime.early.withdrawContext(SERVER_REMOVED);
            await this.options.settleRevocations?.();
            await runtime.acp.closeAll();

            const deadline = Date.now() + REMOVAL_FLUSH_MS;

            await runtime.poster.persisted();

            while (runtime.poster.busy && Date.now() < deadline) {
                // eslint-disable-next-line no-await-in-loop -- the posts go out on timers of their own; this only waits for them
                await new Promise((resolve) => {
                    setTimeout(resolve, REMOVAL_POLL_MS);
                });
                // eslint-disable-next-line no-await-in-loop -- the state is persisted again after each wait
                await runtime.poster.persisted();
            }
        } catch (error) {
            // The removal failed: the runtime is kept with its poster and its unfinished turns, and starts are allowed again, so
            // the server works as before and a later removal can run.
            runtime.acp.reopen();

            throw error;
        } finally {
            this.removing.delete(deviceId);
        }

        // No await from the loop's last check of `busy` to here: nothing can be queued in between. Nothing may still run on the
        // dropped runtime (this also releases its sleep-lock source), and a later start for the server gets a new runtime.
        runtime.poster.stop();
        runtime.acp.retire();
        this.runtimes.delete(deviceId);
    }

    /** The account removed this server (`HostPoster.noteRemoval`): its agents end at once. The server stays in the list until the person removes it here. */
    private async endRemoved(deviceId: string): Promise<void> {
        this.options.onRemoved?.();

        try {
            await this.runtimes.get(deviceId)?.acp.closeAll();
        } catch (error) {
            this.options.log?.(`[acp-host] an agent of a removed server could not be ended: ${(error as Error).message}`);
        }
    }

    private consentOf(deviceId: string, agentKey: string, folder: string): ServerRecord["acpConsents"][number] | undefined {
        return this.record(deviceId).acpConsents.find((candidate) => candidate.agentKey === agentKey && candidate.folderPath === folder);
    }

    /** Throws, as the server would at a start, for a project that tells agents to run something and is not trusted. */
    private async requireTrusted(deviceId: string, agentKey: string, folder: string): Promise<void> {
        const consent = this.consentOf(deviceId, agentKey, folder);

        if (consent === undefined) {
            throw new Error("the agent is not approved for that folder");
        }

        if (this.record(deviceId).acpTrustedProjects.includes(consent.folderId)) {
            return;
        }

        const found = JSON.parse(await this.options.core.hostProjectSettings(deviceId, consent.folderId)) as string[];

        if (found.length > 0) {
            throw new Error(`${UNTRUSTED_PROJECT}: ${found.join(", ")}`);
        }
    }

    private record(deviceId: string): ServerRecord {
        const server = this.options.servers().find((candidate) => candidate.deviceId === deviceId);

        if (server === undefined) {
            throw new Error("that server is not paired with this computer");
        }

        return server;
    }

    private create(deviceId: string): ServerRuntime {
        const { options } = this;
        const poster: HostPoster = new HostPoster({
            cancelTurn: (sessionId, turnId) => {
                this.runtimes.get(deviceId)?.acp.cancelTurn(sessionId, turnId);
                this.runtimes.get(deviceId)?.early.cancel(sessionId, turnId);
            },
            deviceId: () => deviceId,
            endpoint: new URL("hosts/ingest", options.backendOrigin()),
            fetch: options.fetch,
            log: options.log,
            removal: {
                holds: (id, payload, signature) => options.core.removalNoticeHolds(id, payload, signature),
                onRemoved: (id) => {
                    options.removed.add(id);
                    void this.endRemoved(id);
                },
                removed: options.removed,
            },
            // No `media`: the folder is on the server, and the files a reply names are read from this computer's disk.
            sessionOver: async (sessionId) => await this.runtimes.get(deviceId)?.acp.closeIdle(sessionId),
            sign: (payload) => options.core.signTurn(payload),
            stateFile: path.join(options.userData, `acp-host-turns-${deviceId}.json`),
        });
        // The server's gateway tokens, signed as the server (its own poster's device and secret). A server's plan never holds the token: it goes to the host in
        // the start request, from the spawner.
        const requests = gatewayRequests({
            deviceId: () => deviceId,
            endpoint: new URL("hosts/ingest", options.backendOrigin()),
            fetch: options.fetch,
            log: options.log,
            sign: (payload) => options.core.signTurn(payload),
        });
        const gateway =
            options.gatewayUrl === undefined
                ? undefined
                : new GatewayTokens({
                      log: options.log,
                      requests,
                      stateFile: path.join(options.userData, `acp-gateway-owed-${deviceId}.json`),
                      url: options.gatewayUrl,
                  });
        const acp = new AcpManager({
            appVersion: options.appVersion,
            // The server judges a start itself, as its process begins. Nothing begins there through this app when an agent starts its own program again, so it is asked.
            checkProject: async (agentKey, folder) => await this.requireTrusted(deviceId, agentKey, folder),
            folderIsRemote: true,
            freePlaces: async () => await poster.checkSessions(),
            gate: options.gate,
            ...gateway !== undefined && { gateway },
            ...(options.questions !== undefined && { questions: options.questions }),
            estimateCost: async (source, turns) => await options.estimateCost?.({ ...source, placeId: deviceId }, turns),
            hostInfo: (agentKey, folder) => {
                const consent = this.consentOf(deviceId, agentKey, folder);

                return consent === undefined ? undefined : { folderId: consent.folderId, folderLabel: consent.folderLabel };
            },
            isRemoved: () => this.isRemoved(deviceId),
            log: options.log,
            observer: poster,
            onChange: options.onChange,
            onQuota: (source, pools) => options.onQuota?.({ ...source, place: this.record(deviceId).name, placeId: deviceId }, pools),
            ...options.onSavedSession !== undefined && { onSavedSession: (nativeSessionId: string) => options.onSavedSession?.(deviceId, nativeSessionId) },
            plan: async (agentKey, folder) => {
                if (folder === null) {
                    throw new Error("a coding agent on a server starts in a folder");
                }

                const plan = JSON.parse(options.core.acpHostSpawnPlan(deviceId, agentKey, folder)) as SpawnPlan;

                // Neore's own agent runs the host binary of the server: checked here, where waiting on ssh blocks nothing, and not inside the start.
                if (isFirstPartyAgent(plan)) {
                    await options.core.hostAgentCheckAsync(deviceId, agentKey, folder);
                }

                return plan;
            },
            sleepLock: options.sleepLock,
            spawn: options.remote.spawner(deviceId),
        });
        const { guidanceEpoch } = options;
        const early = new EarlySends({
            contextAllowed: () => options.contextAllowed(deviceId),
            finished: options.finished,
            ...guidanceEpoch !== undefined && { guidanceEpoch: () => guidanceEpoch(deviceId) },
            isLost: (sessionId) => poster.isLost(sessionId),
            log: options.log,
            observer: poster,
            send: (sessionId, text, { asWritten, context, holdToAsking, keepStanding, keyWords, origin, turnId }) => {
                // The core refuses such a call for a server. One that came this far all the same must not run as the person's.
                if (origin !== undefined) {
                    throw new Error(ORIGINS[origin.kind].notHere);
                }

                acp.send(sessionId, text, { asWritten, context, holdToAsking, keepStanding, keyWords, origin, turnId });
            },
            statusOf: (sessionId) => acp.statusOf(sessionId),
        });

        return { acp, early, poster };
    }
}

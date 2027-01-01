/**
 * The gateway token of a web-started session of Neore's own agent (plan 046, S5b; the backend's side is `backend/lunora/acp/gateway-token-http.ts`).
 *
 * - **The requests** (`gatewayRequests`): the mint (`POST /hosts/gateway-token`) and the revoke (`POST /hosts/gateway-token/revoke`), signed in Rust like a
 *   turn post (`DeviceCore.signTurn`) and sent through `signed-post.ts`. Every mint carries a FRESH `mintId`: the backend claims it once, and a retry with the
 *   same one is `replayed` for ever. The answer is read for `{ token }` of the gateway's shape and nothing else.
 * - **The state** (`GatewayTokens`): which sessions a token was asked for and the revoke each owes, kept in a file of session ids (never a token) so a revoke
 *   the app was quitting under is sent at the next launch. One per computer and one per server.
 * - **The start** (`GatewayStart`): one attempt per start. It wraps the plan: a first plan made WITHOUT a token says whether the person chose the route, the
 *   mint follows, and a second plan carries the token and the gateway's address. Any outcome but a token starts the session on the person's own keys, with a
 *   fixed notice in the session and no retry.
 *
 * The token is returned to the caller once. It is never stored, logged, shown or put in an environment here: the only text logged is a fixed reason word.
 */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomic } from "../atomic-file";
import { readState } from "../state-file";
import type { SignedPostOptions } from "./signed-post";
import { isRecord, postSigned } from "./signed-post";
import type { SpawnPlan } from "./types";

/** What a minted token is handed to the core with: the token and the gateway's address (a build constant), both or neither. */
export interface GatewayGrant {
    token: string;
    url: string;
}

/** The name the token has on the agent's first stdin line and in a plan's `secrets` (the core's `GATEWAY_TOKEN_NAME`). */
export const GATEWAY_TOKEN_NAME = "NEORE_GATEWAY_TOKEN";

/** What the session says, once, when its start asked for a token and went on without one. Fixed: no reason from the backend is in it. */
export const GATEWAY_NOTICE = "This session is not using your organization's model route and runs on your own keys.";

/**
 * The core's plan for a start, with the token and address of a mint when there is one: the only way a computer's token reaches the core, which puts it on the
 * agent's first stdin line and in the plan's `secrets` (for masking) and refuses it for any agent or start it is not for.
 */
export const spawnPlanWith = async (
    core: { acpSpawnPlanAsync: (agentKey: string, folder: string | null, gatewayToken?: string | null, gatewayUrl?: string | null) => Promise<string> },
    agentKey: string,
    folder: string | null,
    gateway?: GatewayGrant,
): Promise<unknown> => JSON.parse(await (gateway === undefined ? core.acpSpawnPlanAsync(agentKey, folder) : core.acpSpawnPlanAsync(agentKey, folder, gateway.token, gateway.url)));

/** The manager's `plan` option: the core's plan, with a grant when there is one. */
export type PlanOf = (agentKey: string, folder: string | null, gateway?: GatewayGrant) => Promise<SpawnPlan> | SpawnPlan;

export interface GatewayTokenOptions extends SignedPostOptions {
    /** This computer's (or the server's) paired device id; undefined while it is not paired. */
    deviceId: () => string | undefined;
    /** `<backend origin>/hosts/ingest`: the two routes are resolved beside it, as the fork-hold question is. */
    endpoint: URL;
    /** Told a fixed reason word, never a token, a body or an error message. */
    log?: (message: string) => void;
    now?: () => number;
}

/**
 * What a mint came to. `unknown` is a request that may have been recorded without the answer reaching here (a deadline, a lost connection, a body that is not
 * one): the backend can hold the member's balance for a token nobody has, so a revoke follows. `none` is an answer that gave no token or a request never sent.
 */
export type MintOutcome = { outcome: "none" } | { outcome: "token"; token: string } | { outcome: "unknown" };

export interface GatewayRequests {
    /** Never throws. One request, no retry. */
    mint: (sessionId: string, folderId: string) => Promise<MintOutcome>;
    /** Whether the backend ANSWERED (so the revoke need not be sent again): a network failure, a deadline, a 401, a 429 and a 5xx did not. Never throws. */
    revoke: (sessionId: string) => Promise<boolean>;
}

/** The mint runs before the agent starts, while the backend's `acp_start` call is claimed (a lease of tens of seconds): a slow backend must not hold the start past it. */
export const MINT_TIMEOUT_MS = 8000;
export const REVOKE_TIMEOUT_MS = 5000;

/** The shape of the gateway's tokens (`gk_` and a bounded run of word characters; the backend makes 64 hex digits): anything else is not put in front of the core. */
const TOKEN_SHAPE = /^gk_[\w-]{8,256}$/u;

/** The backend's refusal words (`vRefusal`) and the route's own are lower-case words with underscores: only those are logged. */
const REASON_SHAPE = /^[a-z_]{1,32}$/u;

/** Statuses that are the backend's last word on a revoke: a malformed or refused one is not made better by sending it again. */
const REVOKE_FINAL_STATUSES = new Set([200, 400, 403, 404]);

/** What a mint's answer comes to; the body is read only as far as the outcome needs, and what is logged is a fixed word. */
const outcomeOfMint = async (response: Response, sessionId: string, log: ((message: string) => void) | undefined): Promise<MintOutcome> => {
    if (response.status === 200) {
        const body: unknown = await response.json();

        if (isRecord(body) && typeof body.token === "string" && TOKEN_SHAPE.test(body.token)) {
            return { outcome: "token", token: body.token };
        }

        log?.(`[neore-desktop] no gateway token for session ${sessionId}: the answer was not a token`);

        return { outcome: "unknown" };
    }

    let reason = `status ${String(response.status)}`;

    // A refusal names its reason in a fixed word; any other body is not read into a message.
    if (response.status === 403) {
        try {
            const body: unknown = await response.json();

            if (isRecord(body) && typeof body.error === "string" && REASON_SHAPE.test(body.error)) {
                reason = body.error;
            }
        } catch {
            // Not JSON: the status stands.
        }
    } else {
        await response.body?.cancel();
    }

    log?.(`[neore-desktop] no gateway token for session ${sessionId}: ${reason}`);

    // A 5xx other than the gateway being down may have recorded the row before it failed.
    return response.status >= 500 && response.status !== 502 ? { outcome: "unknown" } : { outcome: "none" };
};

export const gatewayRequests = (options: GatewayTokenOptions): GatewayRequests => {
    const post = async (route: string, claims: Record<string, unknown>, timeoutMs: number, using: SignedPostOptions = options): Promise<Response> => {
        const payload = JSON.stringify({ ...claims, deviceId: options.deviceId(), issuedAt: (options.now ?? Date.now)(), kind: "turn", v: 1 });

        return await postSigned(using, new URL(route, options.endpoint), payload, timeoutMs);
    };

    const mint = async (sessionId: string, folderId: string): Promise<MintOutcome> => {
        if (options.deviceId() === undefined) {
            return { outcome: "none" };
        }

        // A core that will not sign sends nothing: that is `none`, while a request that went out and did not come back is `unknown`.
        let sent = false;
        const signing: SignedPostOptions = {
            ...options.fetch !== undefined && { fetch: options.fetch },
            sign: (payload) => {
                const signature = options.sign(payload);

                sent = true;

                return signature;
            },
        };

        try {
            const response = await post("gateway-token", { check: "gateway_mint", folderId, mintId: randomUUID(), sessionId }, MINT_TIMEOUT_MS, signing);

            return await outcomeOfMint(response, sessionId, options.log);
        } catch {
            options.log?.(`[neore-desktop] no gateway token for session ${sessionId}: not reachable`);

            return { outcome: sent ? "unknown" : "none" };
        }
    };

    const revoke = async (sessionId: string): Promise<boolean> => {
        if (options.deviceId() === undefined) {
            return false;
        }

        try {
            const response = await post("gateway-token/revoke", { check: "gateway_revoke", sessionId }, REVOKE_TIMEOUT_MS);

            await response.body?.cancel();

            return REVOKE_FINAL_STATUSES.has(response.status);
        } catch {
            // Best effort: owed again until the backend answers.
            return false;
        }
    };

    return { mint, revoke };
};

/** One start's dealings with the gateway token (`GatewayTokens.forStart`). */
export interface GatewayStart {
    /** The token this start was given, and the address to hand the core with it; undefined until a mint answered one, and again once it was given back. */
    readonly grant: GatewayGrant | undefined;

    /**
     * The core's plan for this start. A start that is not on the route gets the core's plan as the core made it. One on the route asks for a token, once
     * (however often the plan is redone), and gets the plan that carries it.
     */
    plan: (planOf: PlanOf, agentKey: string, folder: string | null) => Promise<SpawnPlan>;
    /** A token was asked for and the start goes on without one: the session says so, in a fixed line. */
    readonly withoutRoute: boolean;
}

export interface GatewayTokensOptions {
    log?: (message: string) => void;
    now?: () => number;
    requests: GatewayRequests;
    /** Runs `run` after `ms` and returns what cancels it; default a timer that does not keep the process alive. A test injects its own. */
    schedule?: (run: () => void, ms: number) => () => void;
    /** A file of the owed revokes (session ids and times, never a token). Absent: they are kept in memory only. */
    stateFile?: string;
    /** Wait before the revoke that follows a mint whose answer is unknown (default 15 s). */
    unknownRevokeMs?: number;
    /** The gateway's address, a BUILD constant of the app (`NEORE_GATEWAY_URL`): given to the core with a minted token and nowhere else. */
    url: string;
}

/** A token lives 8 hours (`HOST_TOKEN_TTL_MS` in the backend); an owed revoke older than that, with a margin, is moot. */
const OWED_LIFETIME_MS = 8 * 60 * 60 * 1000 + 10 * 60 * 1000;

/** How long an unanswered revoke of an ended session waits before it is sent again: the last delay repeats. */
const RETRY_DELAYS_MS = [30_000, 120_000, 600_000];

const DEFAULT_UNKNOWN_REVOKE_MS = 15_000;

/** How long the unpair waits for the revokes it sends before the pairing goes. */
const SETTLE_MS = 5000;

const defaultSchedule = (run: () => void, ms: number): (() => void) => {
    const timer = setTimeout(run, ms);

    timer.unref();

    return () => {
        clearTimeout(timer);
    };
};

export class GatewayTokens {
    /** Sessions a token was asked for and whose revoke the backend has not answered, with when it was asked. */
    private readonly owed = new Map<string, number>();

    /** The file of the run before is there and could not be read: what it owes is still in it, so it is not written over. */
    private isUnreadable = false;

    /** Those of them whose session has ended (or never came back after a restart): the revoke is being sent, and sent again until answered. */
    private readonly ended = new Set<string>();

    private readonly attempts = new Map<string, number>();

    private readonly sending = new Map<string, Promise<void>>();

    private readonly loaded: Promise<void>;

    private writing: Promise<void> = Promise.resolve();

    public constructor(private readonly options: GatewayTokensOptions) {
        this.loaded = this.load();
    }

    /** Settles once the file of owed revokes was read and the revokes of the run before were sent the first time. */
    public async ready(): Promise<void> {
        await this.loaded;
    }

    /** One start's ask. Undefined for a start the backend did not make (a prompt typed here): it has no session of the backend's to ask for. */
    public forStart(remote: { folderId: string; sessionId: string } | undefined): GatewayStart | undefined {
        if (remote === undefined) {
            return undefined;
        }

        const { folderId, sessionId } = remote;
        let asked = false;
        let failed = false;
        let grant: GatewayGrant | undefined;

        // The plan the core made while a token from an earlier plan of this start was held (the loop redoes the plan when approvals change, and the person may
        // have unset the route meanwhile): the core refuses a token for a start that is not on the route, and a server's plan takes none, so only its flag says so.
        // Either way the token is given back and the start goes on without it; it never fails for it.
        const settled = async (planOf: PlanOf, agentKey: string, folder: string | null): Promise<SpawnPlan> => {
            const held = grant;
            let plan: SpawnPlan;

            try {
                plan = await planOf(agentKey, folder, held);
            } catch (error) {
                if (held === undefined) {
                    throw error;
                }

                grant = undefined;
                this.release(sessionId);

                return await planOf(agentKey, folder);
            }

            if (held !== undefined && plan.gatewayRoute !== true) {
                grant = undefined;
                this.release(sessionId);
            }

            return plan;
        };

        return {
            get grant() {
                return grant;
            },
            plan: async (planOf, agentKey, folder) => {
                const first = await settled(planOf, agentKey, folder);

                // Only the core knows the person chose the route, and only a plan made without a token says so before one is asked for. One attempt per start.
                if (asked || first.gatewayRoute !== true) {
                    return first;
                }

                asked = true;

                const minted = await this.ask(sessionId, folderId);

                if (minted.outcome !== "token") {
                    failed = true;

                    return first;
                }

                grant = { token: minted.token, url: this.options.url };

                return await settled(planOf, agentKey, folder);
            },
            get withoutRoute() {
                return asked && failed;
            },
        };
    }

    /** The sessions a token was asked for whose session has not ended. */
    public live(): string[] {
        const live: string[] = [];

        for (const sessionId of this.owed.keys()) {
            if (!this.ended.has(sessionId)) {
                live.push(sessionId);
            }
        }

        return live;
    }

    /**
     * The session ended (whatever ended it), or the start failed: its revoke goes out now, without waiting, and is owed until the backend answers. A session
     * no token was asked for owes nothing.
     */
    public release(sessionId: string): void {
        if (!this.owed.has(sessionId)) {
            return;
        }

        this.ended.add(sessionId);
        this.send(sessionId);
    }

    /** The app is quitting: every live session's revoke is sent and not waited for. What is not answered stays in the file for the next launch. */
    public releaseAll(): void {
        for (const sessionId of this.live()) {
            this.release(sessionId);
        }
    }

    /** The pairing is going: every owed revoke is sent while the core can still sign it, and waited for (a short while). */
    public async settleAll(): Promise<void> {
        await this.loaded;

        for (const sessionId of this.live()) {
            this.release(sessionId);
        }

        let timer: ReturnType<typeof setTimeout> | undefined;
        const gave = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SETTLE_MS);
        });

        await Promise.race([Promise.allSettled(this.sending.values()), gave]);
        clearTimeout(timer);
    }

    /** Sends again every revoke owed by an ended session: the computer has just been paired (the file of an earlier run was waiting for it). */
    public kick(): void {
        for (const sessionId of this.ended) {
            this.send(sessionId);
        }
    }

    private async ask(sessionId: string, folderId: string): Promise<MintOutcome> {
        await this.loaded;
        // Before the request: an answer can be lost after the backend recorded the row, so a revoke is owed whatever comes back, and a quit while it is out
        // must find it in the file.
        this.owe(sessionId);
        await this.persist();

        // The revoke could not be written down, and after a crash the token would stay good for hours: none is asked for.
        if (this.isUnreadable) {
            this.owed.delete(sessionId);

            return { outcome: "none" };
        }

        const minted = await this.options.requests.mint(sessionId, folderId);

        // Again, always: a quit or an unpair while the request was out sent a revoke before there was a token to give back, and whatever it answered, this
        // start now owes its own at its end (an answer that arrives later finds the session live again and leaves it owed).
        this.owe(sessionId);
        await this.persist();

        if (minted.outcome === "unknown") {
            // The backend may have recorded a token for this session and held the member's balance for it while nobody has it: ask it to let go soon, and the
            // revoke owed at the session's end covers a mint that finishes after this one.
            this.later(() => {
                // Not waited for and not owed less: the answer does not clear the revoke owed at the session's end.
                void this.revokeAnswered(sessionId);
            }, this.options.unknownRevokeMs ?? DEFAULT_UNKNOWN_REVOKE_MS);
        }

        return minted;
    }

    private owe(sessionId: string): void {
        this.owed.set(sessionId, (this.options.now ?? Date.now)());
        this.ended.delete(sessionId);
    }

    /** Whether the backend answered the revoke. The requests never reject; a stand-in that does is an unanswered revoke, not an unhandled one. */
    private async revokeAnswered(sessionId: string): Promise<boolean> {
        try {
            return await this.options.requests.revoke(sessionId);
        } catch {
            return false;
        }
    }

    /** Sends the revoke of an ended session, once at a time, and keeps it owed (and tries again) until the backend answers. */
    private send(sessionId: string): void {
        if (this.sending.has(sessionId)) {
            return;
        }

        const run = (async () => {
            const answered = await this.revokeAnswered(sessionId);

            this.sending.delete(sessionId);

            // A session that asked again meanwhile (the same id) owes a new one.
            if (!this.ended.has(sessionId)) {
                return;
            }

            if (answered) {
                this.owed.delete(sessionId);
                this.ended.delete(sessionId);
                this.attempts.delete(sessionId);
                await this.persist();

                return;
            }

            this.retryLater(sessionId);
        })();

        this.sending.set(sessionId, run);
    }

    private retryLater(sessionId: string): void {
        const asked = this.owed.get(sessionId);
        const now = (this.options.now ?? Date.now)();

        // A token this old has expired on its own.
        if (asked === undefined || now - asked > OWED_LIFETIME_MS) {
            this.owed.delete(sessionId);
            this.ended.delete(sessionId);
            this.attempts.delete(sessionId);
            // eslint-disable-next-line unicorn/prefer-await -- not awaited on purpose; `persist` never rejects
            this.persist().catch(() => undefined);

            return;
        }

        const attempt = this.attempts.get(sessionId) ?? 0;

        this.attempts.set(sessionId, attempt + 1);
        this.later(() => this.send(sessionId), RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)] ?? 600_000);
    }

    private later(run: () => void, ms: number): void {
        (this.options.schedule ?? defaultSchedule)(run, ms);
    }

    /** Reads what the run before left owed and sends it: no session of this run holds those, so every one is ended. */
    private async load(): Promise<void> {
        await this.readOwed();

        for (const sessionId of this.ended) {
            this.send(sessionId);
        }
    }

    /** Takes in what the file owes, and answers which sessions that added. A file that cannot be read is kept as it is, and read again at the next write. */
    private async readOwed(): Promise<string[]> {
        const { stateFile } = this.options;
        const added: string[] = [];

        if (stateFile === undefined) {
            return added;
        }

        let text: string | undefined;

        try {
            text = await readState(stateFile);
            this.isUnreadable = false;
        } catch {
            if (!this.isUnreadable) {
                this.options.log?.("[neore-desktop] the revokes owed for gateway tokens could not be read; nothing is saved over them until they can be");
            }

            this.isUnreadable = true;

            return added;
        }

        try {
            const parsed: unknown = JSON.parse(text ?? "{}");
            const sessions = isRecord(parsed) && isRecord(parsed.sessions) ? parsed.sessions : {};
            const now = (this.options.now ?? Date.now)();

            for (const [sessionId, askedAt] of Object.entries(sessions)) {
                if (typeof askedAt !== "number" || now - askedAt > OWED_LIFETIME_MS || this.owed.has(sessionId)) {
                    continue;
                }

                this.owed.set(sessionId, askedAt);
                this.ended.add(sessionId);
                added.push(sessionId);
            }
        } catch {
            // Not ours: nothing is owed.
        }

        return added;
    }

    /** Rewrites the file after the writes already queued, so an older state never lands over a newer one. Never rejects. */
    private async persist(): Promise<void> {
        const { stateFile } = this.options;

        if (stateFile === undefined) {
            return;
        }

        const write = async (): Promise<void> => {
            if (this.isUnreadable) {
                // What this run owes is merged with what the file still says, once it can be read; until then it stays as it is.
                const added = await this.readOwed();

                if (this.isUnreadable) {
                    return;
                }

                for (const sessionId of added) {
                    this.send(sessionId);
                }
            }

            try {
                await mkdir(path.dirname(stateFile), { recursive: true });
                await writeFileAtomic(stateFile, JSON.stringify({ sessions: Object.fromEntries(this.owed) }), { mode: 0o600 });
            } catch {
                this.options.log?.("[neore-desktop] the revokes owed for gateway tokens could not be written");
            }
        };

        const previous = this.writing;

        this.writing = (async () => {
            await previous;
            await write();
        })();
        await this.writing;
    }
}

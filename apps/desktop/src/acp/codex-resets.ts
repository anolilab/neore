/**
 * The resets a ChatGPT plan gives Codex: how many are left, and using one, which clears the plan's limits now.
 *
 * ACP has no word for them, so Codex is asked itself: its adapter runs the Codex it brings (`cli app-server`), started from the agent's
 * own plan, and Codex answers from its own sign-in. Neore reads no credential here and names no address of the provider.
 *
 * Using a reset cannot be undone, so a try is bound to one account and one reset. The page names an agent and nothing else, the person says
 * yes to a question of the shell, and the account is read again after that yes. The try is on disk before it is sent (`reset-attempts.ts`)
 * and stays open until the provider says what became of it: the next try of that account repeats it, with the same reset and the same key.
 */
import { randomUUID } from "node:crypto";

import type { NativeQuestion } from "../ask-native";
import { programOf } from "../inference/agent-launch";
import { isRecord } from "./child-updates";
import type { JsonRpcConnection } from "./jsonrpc";
import type { AcpManager } from "./manager";
import { METHOD, withTimeout } from "./protocol";
import type { AgentQuotas } from "./quota";
import { localQuotaId, quotaPoolsOf } from "./quota";
import type { Attempt } from "./reset-attempts";
import { ResetAttempts } from "./reset-attempts";
import { RpcError } from "./rpc-error";
import type { AcpView } from "./types";

export const RESETS_FILE = "codex-resets.json";

/** What the adapter runs its own Codex with, speaking JSON-RPC on stdin and stdout. */
const APP_SERVER = ["cli", "app-server"];

/** Longer than Codex waits for the provider itself (10 s), so its own error is the one that is told. */
const ANSWER_MS = 20_000;

/** Codex refused the request itself (not signed in, no ChatGPT plan): it asked the provider for nothing. */
const INVALID_REQUEST = -32_600;

/** `busy`: another one is being used right now. `unanswered`: one was sent, and nobody knows what became of it. */
export type ResetOutcome = "already_used" | "busy" | "cancelled" | "no_reset" | "nothing_to_reset" | "unanswered" | "used";

const OUTCOMES = new Map<unknown, ResetOutcome>([
    ["alreadyRedeemed", "already_used"],
    ["noCredit", "no_reset"],
    ["nothingToReset", "nothing_to_reset"],
    ["reset", "used"],
]);

export interface AgentResets {
    /** When the one that is used next expires, epoch ms. */
    expiresAt?: number;
    /** The agent, as `AgentQuota.id` names it. */
    id: string;
    /** A try was sent and nobody knows what became of it. */
    isOpen: boolean;
    /** Its name, for a page that has no limits of it to show. */
    label: string;
    left: number;
}

/** What Codex says of the resets of its account; what it does not say is absent. */
interface Resets {
    account?: string;
    /** The one that expires first. */
    creditId?: string;
    expiresAt?: number;
    left?: number;
}

interface Agent {
    id: string;
    key: string;
    label: string;
}

/** The answer to `account/rateLimits/read`. */
export const resetsOf = (answer: unknown): Resets => {
    if (!isRecord(answer)) {
        return {};
    }

    const { accountId, rateLimitResetCredits: summary } = answer;
    const account = typeof accountId === "string" && accountId !== "" ? { account: accountId } : {};

    if (!isRecord(summary) || !Number.isSafeInteger(summary.availableCount)) {
        return account;
    }

    const [next] = (Array.isArray(summary.credits) ? summary.credits : [])
        .flatMap((credit: unknown) =>
            isRecord(credit) && credit.status === "available" && typeof credit.id === "string" && credit.id !== ""
                ? [{ creditId: credit.id, ...(typeof credit.expiresAt === "number" && { expiresAt: credit.expiresAt * 1000 }) }]
                : [],
        )
        .toSorted((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));

    return { ...account, ...next, left: Math.max(0, summary.availableCount as number) };
};

const readResets = async (codex: JsonRpcConnection): Promise<Resets> =>
    resetsOf(await withTimeout(codex.request("account/rateLimits/read", undefined), ANSWER_MS, "Codex did not answer"));

const questionOf = (label: string, left: number | undefined, isRepeated: boolean): NativeQuestion => {
    const count = left === 1 ? "This is the last reset of your plan." : `Your plan has ${String(left)} resets left. This uses one.`;
    const what = isRepeated
        ? "Codex did not answer when you used a reset before. This asks again about that one: it is used now if it was not used yet. A second one is not used."
        : count;

    return { accept: "Use a reset", detail: `${what}\n\nIt clears the limits of ${label} now and cannot be undone.`, message: `Use a reset for ${label}?` };
};

export class CodexResets {
    private readonly attempts: ResetAttempts;

    /** One at a time for the whole computer: two agents can share one login. */
    private isBusy = false;

    private sending = false;

    public constructor(
        private readonly options: {
            agents: () => Pick<AcpManager, "withAgent" | "withCommand">;
            appVersion: string;
            /** Where a try is kept until it is known what became of it. */
            file: string;
            newKey?: () => string;
            quotas: Pick<AgentQuotas, "forget" | "list" | "note">;
            /** The agents of this computer. One on a server is not among them: its Codex is not started from here. */
            registered: () => AcpView["agents"];
        },
    ) {
        this.attempts = new ResetAttempts(options.file);
    }

    /** A try is under way: quitting now would lose its answer. */
    public get isSending(): boolean {
        return this.sending;
    }

    /** What is left for each Codex of this computer, and whether a try is open. One with neither is left out. */
    public async list(): Promise<AgentResets[]> {
        const answers = await Promise.all(this.agents().map(async (agent) => await this.look(agent)));

        return answers.filter(({ isOpen, left }) => isOpen || left > 0);
    }

    /** Uses one reset of the agent `id`, once `confirm` has the person's yes. Throws only when no reset was used and no try is open. */
    public async use(id: string, confirm: (question: NativeQuestion) => Promise<boolean>): Promise<ResetOutcome> {
        const agent = this.agents().find((candidate) => candidate.id === id);

        if (agent === undefined) {
            throw new Error("that agent has no resets");
        }

        if (this.isBusy) {
            return "busy";
        }

        this.isBusy = true;

        try {
            const outcome = await this.useNow(agent, confirm);

            if (outcome === "used" || outcome === "already_used") {
                await Promise.all(this.agents().map(async (codex) => await this.refresh(codex)));
            }

            return outcome;
        } finally {
            this.isBusy = false;
        }
    }

    private async look({ id, key, label }: Agent): Promise<AgentResets> {
        let seen: Resets = {};

        try {
            seen = await this.withCodex(key, readResets);
        } catch {
            // Not signed in, no ChatGPT plan, too old or offline: only an open try is known.
        }

        const { account, creditId, expiresAt, left } = seen;
        // Only one whose account and id are known can be used safely.
        const usable = account !== undefined && creditId !== undefined ? (left ?? 0) : 0;

        return { id, isOpen: this.isOpen(id, account), label, left: usable, ...(usable > 0 && expiresAt !== undefined && { expiresAt }) };
    }

    /** Without an account, whether this agent sent a try that is open, whoever is signed in now. */
    private isOpen(id: string, account: string | undefined): boolean {
        return account === undefined ? this.attempts.isOpenFor(id) : this.attempts.get(account) !== undefined;
    }

    private async useNow(agent: Agent, confirm: (question: NativeQuestion) => Promise<boolean>): Promise<ResetOutcome> {
        let account: string | undefined;

        try {
            const seen = await this.withCodex(agent.key, readResets);

            ({ account } = seen);

            if (account === undefined) {
                throw new Error("Codex does not say whose plan it is");
            }

            const open = this.attempts.get(account);

            if (open === undefined && seen.left === 0) {
                return "no_reset";
            }

            const attempt = open ?? this.newAttempt(agent, seen);

            // With none left there is nothing to say yes to: the open try is only asked what became of it.
            if (seen.left !== 0 && !(await confirm(questionOf(agent.label, seen.left, open !== undefined)))) {
                return "cancelled";
            }

            return await this.send(agent.key, account, attempt, open !== undefined);
        } catch (error) {
            // This time nothing was sent, but an earlier try may have used one.
            if (this.isOpen(agent.id, account)) {
                return "unanswered";
            }

            throw error;
        }
    }

    private newAttempt(agent: Agent, { creditId, left }: Resets): Attempt {
        if (creditId === undefined || left === undefined) {
            throw new Error("Codex does not say which resets there are");
        }

        return { agent: agent.id, creditId, key: (this.options.newKey ?? randomUUID)() };
    }

    /** Throws when it was not sent, or was refused as a request, which used nothing. */
    private async send(agentKey: string, account: string, attempt: Attempt, isRepeated: boolean): Promise<ResetOutcome> {
        let sent: ResetOutcome | undefined;

        this.sending = true;

        try {
            await this.withCodex(agentKey, async (codex) => {
                const now = await readResets(codex);

                // The person may have signed in to another account while the question was open.
                if (now.account !== account) {
                    throw new Error("Codex is signed in to another account now");
                }

                this.attempts.keep(account, attempt);
                sent = "unanswered";

                try {
                    const answer = await withTimeout(
                        codex.request("account/rateLimitResetCredit/consume", { creditId: attempt.creditId, idempotencyKey: attempt.key }),
                        ANSWER_MS,
                        "Codex did not answer",
                    );

                    sent = (isRecord(answer) ? OUTCOMES.get(answer.outcome) : undefined) ?? "unanswered";
                } catch (error) {
                    // A refusal says that this request did nothing. Of an earlier one it says nothing: that try stays open.
                    if (!isRepeated && error instanceof RpcError && error.code === INVALID_REQUEST) {
                        this.attempts.settle(account);
                        sent = undefined;
                    }

                    throw error;
                }
            });
        } catch (error) {
            if (sent === undefined) {
                throw error;
            }
        } finally {
            this.sending = false;
        }

        if (sent === undefined || sent === "unanswered") {
            return "unanswered";
        }

        this.attempts.settle(account);

        return sent;
    }

    private agents(): Agent[] {
        return this.options
            .registered()
            .filter((agent) => programOf(agent) === "codex")
            .map(({ key, label }) => {
                return { id: localQuotaId(key), key, label };
            });
    }

    private async withCodex<Result>(agentKey: string, use: (codex: JsonRpcConnection) => Promise<Result>): Promise<Result> {
        return await this.options.agents().withCommand(agentKey, APP_SERVER, async (codex) => {
            const clientInfo = { name: "neore", title: "Neore", version: this.options.appVersion };

            await withTimeout(codex.request("initialize", { capabilities: null, clientInfo }), ANSWER_MS, "Codex did not start");
            codex.notify("initialized", undefined);

            return await use(codex);
        });
    }

    /** The limits an agent last reported are not true any more: it is asked again, and forgotten when it does not say. */
    private async refresh({ id, key, label }: Agent): Promise<void> {
        const isKept = (): boolean => this.options.quotas.list().some((quota) => quota.id === id);

        if (!isKept()) {
            return;
        }

        try {
            const pools = await this.options.agents().withAgent(key, null, {}, async ({ connection, scrub }) =>
                quotaPoolsOf(await withTimeout(connection.request(METHOD.quotaStatus, {}), ANSWER_MS, "the agent did not answer"), scrub),
            );

            if (pools === undefined) {
                throw new Error("no snapshot");
            }

            // Signed out or unpaired meanwhile: the answer is about the account that is gone.
            if (isKept()) {
                this.options.quotas.note({ agentKey: key, agentLabel: label }, pools);
            }
        } catch {
            this.options.quotas.forget(key);
        }
    }
}

/** The `neore:agent-resets` handler. */
export const createAgentResetsHandler
    = <Event>(dependencies: { isTrusted: (event: Event) => boolean; list: () => Promise<AgentResets[]> }) =>
        async (event: Event): Promise<AgentResets[]> => {
            if (!dependencies.isTrusted(event)) {
                throw new Error("agent-resets: untrusted sender");
            }

            return await dependencies.list();
        };

/** The `neore:use-agent-reset` handler: the page names an agent, the shell asks the person. */
export const createUseAgentResetHandler
    = <Event>(dependencies: { isTrusted: (event: Event) => boolean; use: (event: Event, id: string) => Promise<ResetOutcome> }) =>
        async (event: Event, id: unknown): Promise<ResetOutcome> => {
            if (!dependencies.isTrusted(event)) {
                throw new Error("use-agent-reset: untrusted sender");
            }

            if (typeof id !== "string") {
                throw new TypeError("use-agent-reset: agent is invalid");
            }

            return await dependencies.use(event, id);
        };

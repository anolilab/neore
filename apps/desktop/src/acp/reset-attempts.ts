/**
 * The tries to use a reset of a plan that were sent and whose end is not known (`codex-resets.ts`), one per account. They outlive a restart:
 * without them the next click would use a second reset. The file names an account by its digest only.
 */
import { createHash } from "node:crypto";

import { StateFile } from "../state-file";
import { isRecord } from "./child-updates";

export interface Attempt {
    /** The agent it was sent through, as `AgentQuota.id` names it. */
    agent: string;
    creditId: string;
    key: string;
}

const digest = (account: string): string => createHash("sha256").update(account).digest("hex");

const isAttempt = (value: unknown): value is [string, Attempt] =>
    Array.isArray(value)
    && typeof value[0] === "string"
    && isRecord(value[1])
    && typeof value[1].agent === "string"
    && typeof value[1].creditId === "string"
    && typeof value[1].key === "string";

export class ResetAttempts {
    private byAccount: Map<string, Attempt>;

    private readonly file: StateFile;

    public constructor(file: string) {
        // A list: what a damaged one held stays unknown after the next write, until the person goes on without it.
        this.file = new StateFile(file, { isPartial: true });

        const stored: unknown = JSON.parse(this.file.text ?? "[]");

        this.byAccount = new Map(Array.isArray(stored) ? stored.filter((entry) => isAttempt(entry)) : []);
    }

    public get(account: string): Attempt | undefined {
        return this.byAccount.get(digest(account));
    }

    public isOpenFor(agent: string): boolean {
        for (const attempt of this.byAccount.values()) {
            if (attempt.agent === agent) {
                return true;
            }
        }

        return false;
    }

    /** Throws when it cannot be kept, or when an earlier one may be missing: then it must not be sent. */
    public keep(account: string, attempt: Attempt): void {
        const id = digest(account);

        if (!this.byAccount.has(id) && this.file.isLost) {
            throw new Error("the file of open tries is damaged or cannot be read, so an earlier one may be missing");
        }

        const next = new Map(this.byAccount).set(id, attempt);

        // The file first: a try that could not be kept is not sent, so it must not count as open either.
        this.write(next);
        this.byAccount = next;
    }

    /** It is known what became of it. */
    public settle(account: string): void {
        if (!this.byAccount.delete(digest(account))) {
            return;
        }

        try {
            this.write(this.byAccount);
        } catch {
            // It is still in the file: after a restart it is repeated once more, and the provider answers the same.
        }
    }

    private write(attempts: Map<string, Attempt>): void {
        this.file.write(JSON.stringify([...attempts]));
    }
}

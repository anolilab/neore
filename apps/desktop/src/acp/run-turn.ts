/**
 * The turn in which the person's rules may answer for them (`packages/device-core/src/unattended/grants.rs`, which judges each request): the first prompt an agent's
 * process gets, in a session that was opened for that run. What works in a session can outlive its turn (a sub-agent, a workflow, a command left running), and the agent
 * does not always say of a request what it belongs to. Where nothing came before, whatever asks was begun by the run.
 */
import type { AllowedRequest, RunRules } from "./origin-prompts";
import type { Turn } from "./turn";

export class RunTurn {
    /** The agent of this process has worked on something: another prompt, or a turn it went on with by itself. */
    private hasWorked = false;

    private open: { rules: RunRules; turn: Turn } | undefined;

    /** `isNew`: the session was opened anew, and neither loaded nor forked. */
    public constructor(private readonly isNew: boolean) {}

    /** Whether the prompt of this turn is the first thing the agent hears. A chat that is handed over was there before. */
    public isFirst(turn: Turn): boolean {
        return this.isNew && !this.hasWorked && turn.handoff === undefined;
    }

    /** The agent begins to work: its prompt leaves, or it goes on by itself. Rules that were still open end. */
    public begins(turn: Turn): void {
        const rules = this.isFirst(turn) ? turn.origin?.rules : undefined;

        this.end();
        this.hasWorked = true;
        this.open = rules && { rules, turn };
    }

    /** No rule answers any more: the agent answered the prompt, or the person said something in its turn. */
    public end(): void {
        this.open?.rules.end();
        this.open = undefined;
    }

    /** What a rule answers to a request of this turn, as the agent sent it. What is not told in time, or after the rules ended, is the person's to answer. */
    public async allows(turn: Turn, params: Record<string, unknown>): Promise<AllowedRequest | undefined> {
        const { open } = this;

        if (open?.turn !== turn) {
            return undefined;
        }

        const allowed = await open.rules.allows(params);

        // The core judged it on a thread of its own. A switch, a rule or an approval that went off here meanwhile takes the yes back: it is asked once more in the same tick.
        return allowed !== undefined && this.open === open && open.rules.stands() ? allowed : undefined;
    }

    /** Whether a rule may answer in this turn: only then is there anything to wait for. */
    public answersIn(turn: Turn): boolean {
        return this.open?.turn === turn;
    }
}

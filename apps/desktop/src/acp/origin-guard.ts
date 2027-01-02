import type { RawOptions } from "./agent-options";
import { AskingMode } from "./asking-mode";
import type { OriginPlace, OriginPrompt, OriginRefusal } from "./origin-prompts";
import { keyWordsKeptBack, notContinuedWords, ORIGINS, refusalWords } from "./origin-prompts";
import type { Turn } from "./turn";
import type { UnacceptedStanding } from "./untrusted-project";
import { unaccepted, wordsAfter } from "./untrusted-project";

/** What the guard uses of the session it is for. */
export interface GuardedSession {
    agentKey: string;
    agentLabel: string;
    /** What the agent called itself in its handshake. */
    agentName: () => string;
    /** The agent's own id of its session. */
    agentSessionId: () => string;
    changeOption: (optionId: string | undefined, valueId: string) => Promise<void>;
    current: () => Turn | undefined;
    /** Ends a turn whose prompt the agent never got. */
    failTurn: (turn: Turn, reason: string) => void;
    /** Where the agent works. */
    folder: string;
    /** The agent is Codex, which takes nothing an API key sent: it reads files without asking, and the key gets the reply. */
    isCodex: () => boolean;
    /** Whether the prompt of this turn is the first thing the agent hears, in a session opened for it (`run-turn.ts`). */
    isFirst: (turn: Turn) => boolean;
    /** Whether the running turn is being stopped already. */
    isStopping: () => boolean;
    /** The agent takes names in a prompt for the person's word, and cannot be told not to (`as-written.ts`). */
    isTooOld: () => boolean;
    /** The agent took none of the project's own settings (`without-project.ts`), so nothing the project says matters. */
    isWithoutProject: () => boolean;
    /** The last turn the agent worked on: one whose prompt went to it, or one of its own. */
    lastAtWork: () => Turn | undefined;
    log: (message: string) => void;
    /** The agent could search the web, which it must not for a prompt nobody typed (`web-search-off.ts`). */
    maySearchTheWeb: () => boolean;
    /** What the agent offers to choose from now. */
    offered: () => RawOptions;
    /** Tells the agent to stop what it does, while the running turn, which it has not heard of yet, goes on. */
    stopAgent: () => void;
    /** Stops the running turn. What waits behind it is judged by itself when its turn comes. */
    stopTurn: () => void;
}

/**
 * Holds one session to what is asked of a prompt nobody typed (`origin-prompts.ts`): the agent gets it only in a mode in which it asks the person, and is stopped when
 * it leaves that mode while it works on it. Rules and reasoning: `docs/agents/acp-key-chats.md`.
 */
export class OriginGuard {
    public readonly mode: AskingMode;

    /** An agent asked for the session (`SessionOptions.hasToAsk`): all its agent does is held to asking, whoever sends the prompt, unless the person chose another mode in the device window. */
    private readonly hasToAsk: boolean;

    /** The turns of such a session that were cut because its agent left the mode, with what the person is told. */
    private readonly cut = new WeakMap<Turn, string>();

    public constructor(
        private readonly session: GuardedSession,
        { firstParty, hasToAsk }: { firstParty: boolean; hasToAsk: boolean },
    ) {
        this.mode = new AskingMode({ firstParty });
        this.hasToAsk = hasToAsk;
    }

    /** Whether the agent gets a prompt of the person's, or one an agent asked for: any, but in a session that has to ask. Nothing may be awaited between this and the request. */
    public takesTyped(turn: Turn): boolean {
        if (!this.hasToAsk || (this.mode.isPermitted && !this.mode.needsChoice)) {
            return true;
        }

        this.session.failTurn(turn, `${this.session.agentLabel} is in a mode in which it does not ask you first, so the message was not sent. Choose its mode in the Neore window on the computer, then send again.`);

        return false;
    }

    /** What the project is found to be before such a prompt, when that keeps it here. Reads files, so it comes before {@link takesPrompt}. */
    public async lookAtProject(prompt: OriginPrompt): Promise<UnacceptedStanding | undefined> {
        return this.session.isWithoutProject() ? undefined : unaccepted(await prompt.project(this.place));
    }

    /** Says behind the reply to such a prompt that the project is no longer known to be what it was before it. */
    public async lookAfter(turn: Turn, prompt: OriginPrompt): Promise<void> {
        const standing = await this.lookAtProject(prompt);

        if (standing !== undefined) {
            turn.appendWhole(`\n\n${wordsAfter(standing, ORIGINS[prompt.kind].words.message)}\n`);
        }
    }

    /**
     * Whether the agent gets the prompt: the person's switch is still the one the call was signed under, the agent asks the person in the mode it is in now, and the
     * core noted the prompt. `given` is all the agent would get, `project` what {@link lookAtProject} found. Where it may not, the turn ends as failed with the reason, and the agent has heard nothing. Nothing may be awaited between this and the request.
     */
    public takesPrompt(turn: Turn, prompt: OriginPrompt, { given, project }: { given: string; project: UnacceptedStanding | undefined }): boolean {
        if (this.keepsBack(turn, prompt, { given, project }, () => prompt.leaves(this.session.agentSessionId(), { ...this.place, agentName: this.session.agentName(), isFirst: this.session.isFirst(turn) }))) {
            return false;
        }

        this.mode.promptLeaves();
        turn.holdToAsking(prompt.kind);

        return true;
    }

    /**
     * Whether the prompt is refused as things stand, and its turn ended for it. Asked by itself before the session is changed for the prompt, which ends what the agent left
     * running: one the agent does not get must change nothing.
     */
    public keepsBack(
        turn: Turn,
        prompt: OriginPrompt,
        { given, project }: { given: string; project: UnacceptedStanding | undefined },
        last: () => OriginRefusal | undefined = () => undefined,
    ): boolean {
        const refusal = this.refusalOf(turn, prompt, { given, project }, last);

        if (refusal === undefined) {
            return false;
        }

        turn.refuse(refusal, refusal === "agent_mode" ? this.mode.label : undefined);
        this.session.failTurn(turn, this.wordsOf(turn, refusal, project));

        return true;
    }

    /**
     * Whether a prompt of the person's brings a key's words to Codex, and its turn ended for it. The backend knows the words and this computer the agent, whatever
     * the person registered it as.
     */
    public keepsKeyWordsBack(turn: Turn): boolean {
        if (!turn.holdsKeyWords || !this.session.isCodex()) {
            return false;
        }

        turn.refuse("key_codex_refused");
        this.session.failTurn(turn, keyWordsKeptBack(this.session.agentLabel));

        return true;
    }

    /**
     * Whether a prompt of the person's goes on with work nobody typed: the backend says so, which knows the chat (`isSaid`), or it is the app's "Continue" and the agent
     * worked on such a thing last. Either is enough, since a backend from before it says nothing.
     */
    public goesOnWithUntyped({ isContinue, isSaid }: { isContinue: boolean; isSaid: boolean }): boolean {
        return isSaid || (isContinue && this.session.lastAtWork()?.heldTo !== undefined);
    }

    /**
     * Whether the agent goes on with work nobody typed: only in a mode in which it asks the person, who may have sent this from another room, and it is stopped when it
     * leaves that mode. A mode they chose before does not count, as for the prompt that began the work. Nothing may be awaited between this and the request.
     */
    public takesContinued(turn: Turn): boolean {
        if (this.keepsContinuedBack(turn)) {
            return false;
        }

        this.mode.promptLeaves();
        turn.holdToAsking("continued");

        return true;
    }

    /** Whether such a prompt is refused as things stand, and its turn ended for it. Asked by itself before the session is changed for the prompt, as {@link keepsBack} is. */
    public keepsContinuedBack(turn: Turn): boolean {
        const searches = this.session.maySearchTheWeb();

        if (!searches && this.mode.asks) {
            return false;
        }

        const { label } = this.mode;

        turn.refuse(searches ? "web_search_on" : "agent_mode", searches ? undefined : label);
        this.session.failTurn(turn, notContinuedWords({ agentLabel: this.session.agentLabel, askingMode: label, searches }));

        return true;
    }

    /** What the agent goes on with by itself is still the doing of what it worked on last. */
    public beginOwnTurn(turn: Turn): void {
        const kind = this.session.lastAtWork()?.heldTo;

        if (kind !== undefined) {
            turn.holdToAsking(kind);
        }
    }

    /**
     * Puts a chat that such a prompt began in the mode in which its agent asks, each time its session opens, for this session alone; one whose word on it is not
     * enough (`AskingMode.needsChoice`) also when it says it is in it. An agent that refuses, or does not answer, is found in the mode it still says, and gets no
     * such prompt.
     */
    public async takeMode(): Promise<void> {
        const change = this.mode.asks ? undefined : this.mode.changeTo(this.session.offered());

        if (change === undefined) {
            return;
        }

        try {
            await this.session.changeOption(change.optionId, change.valueId);
        } catch (error) {
            this.session.log(`the agent did not change to the mode in which it asks: ${(error as Error).message}`);
        }
    }

    /** What the agent says of its mode by itself. */
    public hearMode(update: Record<string, unknown>): void {
        this.mode.hear(this.session.agentSessionId(), update);
        this.stopIfModeLeft();
    }

    /** Stops the agent when it no longer asks while it works on what nobody typed, unless the person chose that mode for it in the device window. */
    public stopIfModeLeft(): void {
        const turn = this.session.current();

        if (turn === undefined || this.session.isStopping() || this.mode.isPermitted) {
            return;
        }

        // The prompt of this turn has not left yet: what the agent does meanwhile, it does for the turn before. The prompt itself is judged as it leaves.
        if (!turn.isAtWork) {
            const last = this.session.lastAtWork();

            if (last !== undefined && (this.hasToAsk || last.heldTo !== undefined)) {
                this.session.stopAgent();
            }

            return;
        }

        if (this.hasToAsk && turn.heldTo === undefined) {
            this.cut.set(turn, `${this.session.agentLabel} left the mode in which it asks you first, so it was stopped. What it did until then stays.`);
            this.session.stopTurn();

            return;
        }

        if (turn.heldTo !== undefined && turn.originRefusal === undefined) {
            turn.refuse("agent_mode_left");
            this.session.stopTurn();
        }
    }

    /** Stops a run whose agent asked something that nobody answered in time: there is nobody it could go on for. The chat stays open. */
    public stopUnanswered(turn: Turn): void {
        if (turn.heldTo !== "unattended" || turn.originRefusal !== undefined || turn !== this.session.current() || this.session.isStopping()) {
            return;
        }

        turn.refuse("unattended_unanswered");
        this.session.stopTurn();
    }

    /** Why a turn was cut here (its agent left the mode, or nobody answered), which is a failure and no Stop of the person's; undefined for any other. */
    public cutReasonOf(turn: Turn): string | undefined {
        const { originRefusal } = turn;
        const reason = this.cut.get(turn);

        if (reason !== undefined) {
            return reason;
        }

        return originRefusal === "agent_mode_left" || originRefusal === "unattended_unanswered" ? this.wordsOf(turn, originRefusal) : undefined;
    }

    private get place(): OriginPlace {
        return { agentKey: this.session.agentKey, folder: this.session.folder };
    }

    private refusalOf(turn: Turn, prompt: OriginPrompt, { given, project }: { given: string; project: UnacceptedStanding | undefined }, last: () => OriginRefusal | undefined): OriginRefusal | undefined {
        try {
            // The typed text by itself too: behind a note or a handoff the agent would not take its slash for a command, but the message still names one.
            const isCommand = this.mode.namesCommand(turn.user, given);
            const found = isCommand ? "names_command" : project && "project_untrusted";

            const searches = this.session.maySearchTheWeb() ? "web_search_on" : undefined;
            // Before anything of the agent's own: no version, mode or setting lets a key's prompt through.
            const codex = prompt.kind === "api_key" && this.session.isCodex() ? "key_codex_refused" : undefined;

            return prompt.refusal(this.place) ?? codex ?? (this.session.isTooOld() ? "agent_outdated" : searches) ?? (this.mode.asks ? found : "agent_mode") ?? last();
        } catch (error) {
            // Nobody can say then that the prompt may go, or that it was noted. Thrown on, it would leave the session busy for good.
            this.session.log(`a prompt nobody typed could not be judged: ${(error as Error).message}`);

            return "not_recorded";
        }
    }

    private wordsOf(turn: Turn, refusal: OriginRefusal, standing?: UnacceptedStanding): string {
        const kind = turn.origin?.kind ?? (turn.heldTo === "continued" ? undefined : turn.heldTo);

        return refusalWords(refusal, {
            agentLabel: this.session.agentLabel,
            ...(this.mode.label !== undefined && { askingMode: this.mode.label }),
            ...(kind !== undefined && { kind }),
            ...(standing !== undefined && { standing }),
        });
    }
}

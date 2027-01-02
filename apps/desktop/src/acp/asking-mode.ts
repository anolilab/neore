/**
 * The mode a session is in, as far as it says whether the agent asks the person: judged for what an API key sent (`origin-prompts.ts`), which nobody typed. A
 * coding agent in a mode of its own that decides by itself never asks, and the core cannot see that.
 *
 * Which modes ask is a table by the agent's own name (`agentInfo.name`) and the mode's exact id. A mode's display name is free text an adapter may change, and is
 * never read. Everything else counts as not asking: a mode the table does not know, any mode of an agent it does not list, and an agent that says nothing of
 * a mode, since silence is no proof that it asks.
 *
 * The ids are read from the messages as they came, not from what is kept to show and report (`agent-options.ts`), which leaves out what it cannot read: a mode the
 * agent did not list, or one that is no id at all, is the mode it is in all the same.
 */
import { beginsWithCommand, namesCodexSkill } from "@neore/ai/utils";

import type { RawOptions } from "./agent-options";

interface AskingModes {
    /**
     * The modes in which the agent asks the person before it changes something. Not before every command: Claude Code runs some that only read by itself, and Codex runs
     * any that fits its sandbox, which reads all the person's account reads and writes nothing. Web search is off for Codex where nobody typed the prompt (`web-search-off.ts`).
     */
    ids: ReadonlySet<string>;
    /** What the person is told to choose: the name the agent gives `prefer`. */
    label: string;
    /** The mode the agent reports does not say who answers its questions. It counts only once the agent took it from this app, in the session that is open. */
    mustBeSet?: true;
    /** Whether a text the agent is given names a command or a skill, which can allow tools in advance (`@neore/ai/utils`, `named-command.ts`). */
    namesCommand: (text: string) => boolean;
    /** The one the computer puts a chat of a key's own in. */
    prefer: string;
}

/**
 * What must be known of an agent before it is added is listed in `docs/agents/acp-key-chats.md` ("Before an agent is added"): a wrong row here undoes all the rest.
 *
 * Read from the published packages: `@agentclientprotocol/claude-agent-acp` 0.120.1 (`dist/session-mode.js`, `buildAvailableModes`) and
 * `@agentclientprotocol/codex-acp` 2.18.0 (`dist/index.js`, `AgentMode`). The repository pins none, so look there again when an adapter gains a mode.
 *
 * Left out on purpose. Claude Code: `auto` (a model decides; where a session starts without a setting of the person's), `acceptEdits`, `bypassPermissions`, and
 * `plan`, in which the same model decides about commands unless the person turned that off (`useAutoModeDuringPlan`). Codex: `workspace-write` (edits the
 * folder unasked), `agent` (a reviewing model decides; where a session starts), `agent-full-access` and every `permission-profile:…` the person made. Gemini CLI
 * as a whole: it changes its mode by itself after an approved plan, or an "always" for an edit, and does not say so. Qwen Code as a whole: in `default` its
 * sub-agents run in `auto-edit` in a trusted folder, which is every folder unless the person turned the trust question on (`resolveSubagentApprovalMode` in 0.34.0).
 *
 * Codex says `read-only` for its sandbox alone: a session it loads or forks keeps the approvals it had, a reviewing model's among them (`AgentMode.initialSelection`,
 * `restoredPermissions`), and nothing it sends names the reviewer. A mode it is given resets them (`applyModeChange`).
 */
const ASKING_MODES: ReadonlyMap<string, AskingModes> = new Map<string, AskingModes>([
    ["@agentclientprotocol/claude-agent-acp", { ids: new Set(["default"]), label: "Manual", namesCommand: beginsWithCommand, prefer: "default" }],
    [
        "@agentclientprotocol/codex-acp",
        {
            ids: new Set(["read-only"]),
            label: "Read-only",
            mustBeSet: true,
            namesCommand: (text) => beginsWithCommand(text) || namesCodexSkill(text),
            prefer: "read-only",
        },
    ],
]);

/** Neore's own agent (`device-core/src/agent/acp/session.rs`, `MODES`): it asks in the first, and changes nothing in the second. It has no commands. */
const OWN_AGENT_MODES: AskingModes = { ids: new Set(["default", "plan"]), label: "Default", namesCommand: () => false, prefer: "default" };

/** Sessions whose words are kept while one opens: a failed load's, and the one that opened instead. */
const MAX_SESSIONS = 4;

/** What the agent says of its mode while one change of it is on its way: a word or two. */
const MAX_HEARD = 20;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const isModeOption = ({ category, id }: { category?: unknown; id?: unknown }): boolean => id === "mode" || String(category).toLowerCase() === "mode";

/** What one message of the agent's says of its mode. */
interface Word {
    /** The modes it says it is in, unread: one for each place that names one. */
    ids: unknown[];
    /** It lists the agent's options, all of them. */
    listsOptions: boolean;
    /** One of `ids` is an option's. */
    namesOption: boolean;
}

/** `undefined` for a message about something else. What cannot be read is a mode too, one that no table holds. */
const wordOf = (message: unknown): Word | undefined => {
    if (!isRecord(message)) {
        return undefined;
    }

    const { configOptions, currentModeId, modes, sessionUpdate } = message;
    const saysOptions = sessionUpdate === "config_option_update" || (configOptions !== undefined && configOptions !== null);
    const entries: unknown[] = Array.isArray(configOptions) ? (configOptions as unknown[]) : [undefined];
    const fromOptions = saysOptions ? entries.filter((entry) => !isRecord(entry) || isModeOption(entry)).map((entry) => (isRecord(entry) ? entry.currentValue : undefined)) : [];
    const ids = [
        ...fromOptions,
        ...(modes === undefined || modes === null ? [] : [isRecord(modes) ? modes.currentModeId : undefined]),
        ...(sessionUpdate === "current_mode_update" ? [currentModeId] : []),
    ];

    return saysOptions || ids.length > 0 ? { ids, listsOptions: saysOptions, namesOption: fromOptions.length > 0 } : undefined;
};

/** The mode as the person can choose it: the agent's option for it, or its legacy modes where it has none. */
export interface ModeChoice {
    choices: { name: string; value: string }[];
    current: string;
    /** What the agent says of the mode is not enough for a message of an API key's: the person has to choose it, though it is shown already ({@link AskingMode.needsChoice}). */
    needsChoice?: true;
    /** Unset for the legacy modes. */
    optionId?: string;
}

/** The modes an agent said a session is in. */
interface Said {
    /** Unread. Empty: it said none. */
    ids: unknown[];
    namesOption: boolean;
}

/** The newest word stands alone. A list of options without a mode says nothing of the legacy one, but takes back what an option said. */
const take = (said: Said, { ids, listsOptions, namesOption }: Word): void => {
    if (ids.length > 0 || (listsOptions && said.namesOption)) {
        Object.assign(said, { ids, namesOption });
    }
};

export const modeChoiceOf = ({ configOptions, modes }: RawOptions): ModeChoice | undefined => {
    const option = configOptions?.find((candidate) => isModeOption(candidate));

    if (option !== undefined) {
        return { choices: option.choices, current: option.currentValue, optionId: option.id };
    }

    // The legacy modes count only when the agent sent no options, as everywhere else (`isOffered`).
    return modes === undefined || (configOptions?.length ?? 0) > 0
        ? undefined
        : { choices: modes.available.map(({ id, name }) => { return { name, value: id }; }), current: modes.current };
};

export class AskingMode {
    private readonly firstParty: boolean;

    private openedId: string | undefined;

    /** The modes the person chose in the device window since a key's prompt last left, while they stand ({@link pick}). */
    private picks: { isOpen: boolean; value: string }[] = [];

    /** Counts what the agent said of its mode by itself. */
    private saidCount = 0;

    /** The newest of that, with the count it had: an answer that comes behind it may only repeat it ({@link answered}). */
    private readonly heard: { at: number; ids: unknown[] }[] = [];

    /** What the agent said of each session, in the order it said it. Of the one that is open alone, once one is. */
    private readonly sessions = new Map<string, Said>();

    /** The mode the agent took from this app and is in since. */
    private taken: string | undefined;

    private table: AskingModes | undefined;

    public constructor({ firstParty }: { firstParty: boolean }) {
        this.firstParty = firstParty;
    }

    /** The agent's own name, from its handshake. */
    public identify(agentId: string): void {
        this.table = this.firstParty ? OWN_AGENT_MODES : ASKING_MODES.get(agentId);
    }

    /** The name of the mode in which the agent asks, or undefined for an agent the table does not list. */
    public get label(): string | undefined {
        return this.table?.label;
    }

    /** Whether the agent asks the person in the mode it is in now. */
    public get asks(): boolean {
        return this.isReportedToAsk && !this.needsChoice;
    }

    /** Whether the agent asks, or is in a mode the person chose for it in the device window since a key's prompt last left. */
    public get isPermitted(): boolean {
        return this.allReported((id) => this.picks.some(({ value }) => value === id) || this.table?.ids.has(id) === true);
    }

    /** Whether the agent says it is in a mode in which it asks, and that word alone is not enough of it. */
    public get needsChoice(): boolean {
        return this.table?.mustBeSet === true && this.isReportedToAsk && this.taken === undefined;
    }

    /** Whether any of these texts names a command or a skill of the agent's. */
    public namesCommand(...texts: string[]): boolean {
        return texts.some((text) => this.table?.namesCommand(text) === true);
    }

    /** How often the agent said something of its mode by itself: {@link answered} is told what it was when the change was asked for. */
    public get said(): number {
        return this.saidCount;
    }

    /** What the agent said by itself: an update of `sessionId`, which may not be open yet. */
    public hear(sessionId: string, update: unknown): void {
        const word = wordOf(update);

        if (word === undefined || (this.openedId !== undefined && sessionId !== this.openedId)) {
            return;
        }

        this.saidCount += 1;
        this.heard.push({ at: this.saidCount, ids: word.ids });
        this.heard.splice(0, this.heard.length - MAX_HEARD);
        this.apply(sessionId, word);
    }

    /** The answer that opens a session, as it arrives. What a new one said before it is older; what a loaded one said is the history it replayed, and says nothing of now. */
    public openingAnswered(sessionId: string, answer: unknown, { isLoaded }: { isLoaded: boolean }): void {
        if (isLoaded) {
            this.sessions.delete(sessionId);
        }

        this.apply(sessionId, wordOf(answer));
    }

    /** The session the chat goes on in: another that was tried before it says nothing any more. */
    public opened(sessionId: string): void {
        const said = this.of(sessionId);

        this.openedId = sessionId;
        this.sessions.clear();
        this.sessions.set(sessionId, said);
    }

    /**
     * The agent answered a change this app asked for: `value` is the mode asked for, unset for a change of something else. What it said of its mode by itself
     * meanwhile (`since` is {@link said} before) and an answer to an older change (`isNewest` false) can each be the newer word, so then both count, unless all of it
     * names the mode asked for: codex-acp tells of the change it makes before it answers.
     */
    public answered(answer: unknown, { isNewest, since, value }: { isNewest: boolean; since: number; value: string | undefined }): void {
        const said = this.now;
        // An answer with no list confirms what was asked for.
        const word = wordOf(answer) ?? (value === undefined ? undefined : { ids: [value], listsOptions: false, namesOption: said.namesOption });

        if (word === undefined) {
            return;
        }

        const isAsked = ({ ids }: { ids: unknown[] }): boolean => ids.every((id) => id === value);
        const meanwhile = this.heard.filter(({ at }) => at > since);
        // One that is no longer kept may have named another.
        const isRepeated = value !== undefined && meanwhile.length === this.saidCount - since && [word, ...meanwhile].every((one) => isAsked(one));
        const isAlone = isNewest && (since === this.saidCount || isRepeated);
        const before = isAlone ? [] : said.ids;

        take(said, word);
        said.ids = [...before, ...said.ids];
        this.taken = isAlone && value !== undefined ? value : this.taken;
        this.forgetTaken();
    }

    /** The agent was asked for another mode and did not answer: it may be in either, until it says so. */
    public unanswered(): void {
        this.now.ids = [...this.now.ids, undefined];
        this.forgetTaken();
    }

    /**
     * The person chooses a mode in the device window. Answers what is called once the agent answered, or did not. While one of the choices is open the agent can
     * be on its way through any of them, so all stand; after that the one it says it is in.
     */
    public pick(value: string): () => void {
        const pick = { isOpen: true, value };

        this.picks.push(pick);

        return () => {
            pick.isOpen = false;

            if (this.picks.every(({ isOpen }) => !isOpen)) {
                this.picks = this.picks.filter((choice) => this.now.ids.includes(choice.value));
            }
        };
    }

    /** A key's prompt leaves, in a mode in which the agent asks: a mode chosen before it is no word on this one. */
    public promptLeaves(): void {
        this.picks = [];
    }

    /** The change that puts the session in the mode its agent asks in, or undefined when the agent is not listed or does not offer it. */
    public changeTo(offered: RawOptions): { optionId?: string; valueId: string } | undefined {
        const mode = modeChoiceOf(offered);
        const prefer = this.table?.prefer;

        if (mode === undefined || prefer === undefined || mode.choices.every(({ value }) => value !== prefer)) {
            return undefined;
        }

        return { ...(mode.optionId !== undefined && { optionId: mode.optionId }), valueId: prefer };
    }

    private get isReportedToAsk(): boolean {
        return this.allReported((id) => this.table?.ids.has(id) === true);
    }

    /** What the agent said of the session that is open. */
    private get now(): Said {
        return this.of(this.openedId ?? "");
    }

    private allReported(isFine: (id: string) => boolean): boolean {
        const { ids } = this.now;

        return ids.length > 0 && ids.every((id) => typeof id === "string" && isFine(id));
    }

    private apply(sessionId: string, word: Word | undefined): void {
        if (word === undefined) {
            return;
        }

        take(this.of(sessionId), word);
        this.forgetTaken();
    }

    /** A mode the agent was given counts until it says it is in another. */
    private forgetTaken(): void {
        if (!this.allReported((id) => id === this.taken)) {
            this.taken = undefined;
        }
    }

    private of(sessionId: string): Said {
        const known = this.sessions.get(sessionId) ?? { ids: [], namesOption: false };
        const [oldest] = this.sessions.keys();

        if (oldest !== undefined && this.sessions.size >= MAX_SESSIONS && !this.sessions.has(sessionId)) {
            this.sessions.delete(oldest);
        }

        this.sessions.set(sessionId, known);

        return known;
    }
}

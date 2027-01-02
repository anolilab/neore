/**
 * Prompts that nobody typed: the call that brought one names its signed `origin`. The agent must ask the person about what it does for such a prompt. The origin's
 * switch is the core's to judge and the agent's mode is judged here (`origin-guard.ts`, `asking-mode.ts`), both right before the prompt goes out.
 *
 * What differs between the kinds of origin is said in {@link ORIGINS}, once for each: a new kind does not compile until it is.
 */

import type { ProjectStanding, UnacceptedStanding } from "./untrusted-project";
import { UNACCEPTED_WORDS } from "./untrusted-project";

/** The kinds the core lets through (`envelope.rs#OriginKind`). */
export type OriginKind = "api_key" | "unattended";

/**
 * What a turn is held to asking for: the prompt nobody typed that it is the work of, or `continued`, a prompt of the person's that goes on with such work. Apart from
 * the kinds, since the person is there: nothing that holds for a run nobody is there for, and no count of a key's turns, goes by it.
 */
export type HeldTo = OriginKind | "continued";

/** What started a run nobody is there for (`envelope.rs#RunSource`). */
export type RunSource = "dependency" | "event" | "manual" | "pull_request" | "schedule" | "webhook";

/**
 * Those that bring text somebody else can have written (`RunSource::brings_others_text` in `envelope.rs`): the person switches them on apart, and the core lets no rule
 * answer in one.
 */
const OTHERS_SOURCES: ReadonlySet<RunSource> = new Set(["event", "pull_request", "webhook"]);

/** The most runs with such text that work or wait on this computer at once, of the three. The backend holds the same number (`acp/lib/run-facts.ts`, whose test reads this). */
export const MAX_OTHERS_TURNS = 1;

export const bringsOthersText = ({ source }: { source?: RunSource }): boolean => source !== undefined && OTHERS_SOURCES.has(source);

/** What sent a prompt, as the person is told. */
export interface OriginSender {
    kind: OriginKind;
    /** What it goes by: the name of an API key, of a schedule. */
    name: string;
    /** Of a run nobody is there for alone. */
    source?: RunSource;
}

/** Where a session works. */
export interface OriginPlace {
    agentKey: string;
    folder: string;
}

interface OriginWords {
    /** A message of this origin, in the middle of a sentence. */
    message: string;
    /** Over the prompt in the device window. */
    sentBy: (sender: OriginSender) => string;
    /** Title of the notice when it starts an agent. */
    startedBy: (sender: OriginSender) => string;
}

interface OriginRules {
    /** The refusal when as many as may be are under way. */
    full: OriginRefusal;
    /** The most turns of this origin that run or wait on this computer at once. The backend holds the same number (`acp/lib/origin.ts`, whose test reads this). */
    maxTurns: number;
    /** The refusal on a server, which has no window to ask in. */
    notHere: OriginRefusal;
    /** The refusal while its switch is off, or is another switch-on than the call was signed under. */
    off: OriginRefusal;
    words: OriginWords;
}

/** How long a request waits for the person (`WAIT` in `acp_permission.rs`): a run is stopped then. */
export const ANSWER_MINUTES = 30;

/** Why such a prompt was not handed to the agent, or its turn was cut: fixed words the backend matches (`backend/lunora/acp/validators.ts#vOriginRefusal`), some of them the core's own. */
export const ORIGIN_REFUSALS = [
    "agent_mode",
    "agent_mode_left",
    "agent_outdated",
    "already_sent",
    "key_codex_refused",
    "not_recorded",
    "key_starts_not_here",
    "key_starts_off",
    "key_turns_full",
    "names_command",
    "project_untrusted",
    "unattended_day_full",
    "unattended_late",
    "unattended_not_here",
    "unattended_off",
    "unattended_others_full",
    "unattended_turns_full",
    "unattended_unanswered",
    "web_search_on",
] as const;

export type OriginRefusal = (typeof ORIGIN_REFUSALS)[number];

export const SOURCE_WORDS: Readonly<Record<RunSource, string>> = {
    dependency: "the task that had waited for another,",
    event: "an event",
    manual: "your “Run now” of",
    pull_request: "the pull request watch",
    schedule: "the schedule",
    webhook: "the webhook",
};

const senderWords = ({ name, source }: OriginSender): string => `${source === undefined ? "a run" : SOURCE_WORDS[source]} “${name}”`;

export const ORIGINS: Readonly<Record<OriginKind, OriginRules>> = {
    api_key: {
        full: "key_turns_full",
        maxTurns: 3,
        notHere: "key_starts_not_here",
        off: "key_starts_off",
        words: {
            message: "a message from an API key",
            sentBy: ({ name }) => `Sent with the API key “${name}”. Nobody typed it:`,
            startedBy: ({ name }) => `Started by the API key “${name}”`,
        },
    },
    unattended: {
        full: "unattended_turns_full",
        maxTurns: 3,
        notHere: "unattended_not_here",
        off: "unattended_off",
        words: {
            message: "the message of a run you were not there for",
            sentBy: (sender) => `Sent by ${senderWords(sender)}. Nobody typed it:`,
            startedBy: (sender) => `Started by ${senderWords(sender)}`,
        },
    },
};

export const originRefusalOf = (word: string): OriginRefusal | undefined => ORIGIN_REFUSALS.find((refusal) => refusal === word);

/** What a call that nobody typed carries besides its command, as the core judged it (`CallOrigin` in `envelope.rs`), and the id of that call. */
export interface OriginCall extends OriginSender {
    callId: string;
    /** Of a run nobody is there for: its prompt leaves before this or not at all, epoch ms. The core judges it. */
    leaveBy?: number;
    /** Of a start: it makes the chat. Believed only of one that asks for no saved session, so it never says anything of a chat that is there. */
    startsChat: boolean;
    switchId: string;
}

/** A file a rule of the person's allowed the agent to change (`Change` in `request_rules.rs`). */
export interface AllowedChange {
    /** Its place in the worktree. Stays on this computer. */
    path: string;
    /** Something runs the file later without asking. */
    runsLater?: boolean;
}

/** A request a rule answered (`Allowed` in `unattended/grants.rs`). */
export interface AllowedRequest {
    change: AllowedChange;
    /** The agent's own option for "yes, this once". */
    optionId: string;
}

/** What is noted of a run on the worktree made for it: its prompt leaves, its agent has nothing more to do, or somebody else writes in its chat (`RunEvent` in `acp_worktree.rs`). */
export type RunEvent = "begins" | "rests" | "taken";

/** What a run left, in numbers (`RunCounts` in `unattended.rs`). The names of the files stay on this computer. */
export interface RunCounts {
    /** Files a rule of the person's let the agent change. */
    changed: number;
    /** How many more worktrees the folder takes. */
    placesLeft: number;
    /** How many it has. */
    placesTaken: number;
    /** Those of `changed` that something runs later without asking. */
    runLater: number;
}

/** The person's rules for one run (`unattended/grants.rs`). The core judges every request; this only asks it. */
export interface RunRules {
    /** Whether a rule answers a request of this turn, given as the agent sent it. Never rejects: what cannot be asked waits for the person. */
    allows: (params: Record<string, unknown>) => Promise<AllowedRequest | undefined>;
    /** What they allowed the run so far, by the core's own record. Undefined for one whose prompt never left. */
    counts: () => RunCounts | undefined;
    /** No rule answers any more. */
    end: () => void;
    /** Reads what they need to know of the worktree, before the prompt leaves. Never rejects. */
    prepare: (folder: string) => Promise<void>;
    /** Whether they still answer, by the core's word of this moment. */
    stands: () => boolean;
}

/** Such a prompt on its way to the agent. */
export interface OriginPrompt extends OriginSender {
    /**
     * The last step before the agent gets the prompt: the core judges the switch once more and, in the same step, notes the prompt on disk by the agent's own
     * id of the session and marks the session. Answers why the prompt must stay, or undefined when it may leave.
     */
    leaves: (nativeSessionId: string, place: OriginPlace & { agentName: string; isFirst: boolean }) => OriginRefusal | undefined;

    /**
     * Looks at what the project the agent works in tells it to run by itself, beside what the person trusted of it. Reads files, so it is asked before the steps above,
     * which wait for nothing.
     */
    project: (place: OriginPlace) => Promise<ProjectStanding>;
    /** Why it may not be sent any more, whatever the agent would do with it: the person's switch is off, or not the one the call was signed under. */
    refusal: (place: OriginPlace) => OriginRefusal | undefined;
    /** What the person allowed in advance. Of a run nobody is there for alone, and used for the first prompt of a session that was opened for it (`run-turn.ts`). */
    rules?: RunRules;
}

interface RefusalContext {
    agentLabel: string;
    /** The mode the person is to choose. */
    askingMode?: string;
    /** Left out for a refusal that is told after a restart, when only the call's receipt is left. */
    kind?: OriginKind;
    /** What the project was found to be, when that is why. */
    standing?: UnacceptedStanding;
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** What the person and the caller read: the agent and the mode to choose, and nothing else of the chat. */
const REFUSAL_WORDS: Readonly<Record<OriginRefusal, (context: RefusalContext & { message: string }) => string>> = {
    agent_mode: ({ agentLabel, askingMode, message }) =>
        (askingMode === undefined
            ? `Neore does not know in which mode ${agentLabel} asks you first, so ${message} was not sent. Send it from the app.`
            : `${agentLabel} is in a mode in which it does not ask you first, so ${message} was not sent. Choose the mode ${askingMode} for this chat in the Neore window on the computer, then send again.`),
    agent_mode_left: ({ agentLabel, message }) =>
        `${agentLabel} left the mode in which it asks you first while it worked on ${message}, so it was stopped. What it did until then stays.`,
    agent_outdated: ({ agentLabel, message }) =>
        `This version of ${agentLabel} takes the names of agents and files in a message for the person's own word, so ${message} was not sent. Update ${agentLabel} on this computer, then send again.`,
    already_sent: ({ message }) =>
        `The app on this computer stopped just as the agent got ${message}, so it was not sent a second time. What the agent did until then stays.`,
    key_codex_refused: ({ agentLabel, message }) =>
        `${agentLabel} takes no message from an API key: it reads files on this computer without asking, and the key would get them back in the reply, so ${message} was not sent. Use another agent, or type the message in the app.`,
    key_starts_not_here: () => "API keys cannot start agents on that machine.",
    key_starts_off: () => "Starts from API keys are switched off on this computer, so the message was not sent.",
    key_turns_full: () => `At most ${String(ORIGINS.api_key.maxTurns)} messages from API keys run on one computer at once.`,
    names_command: ({ agentLabel, message }) =>
        `A slash command or a skill of ${agentLabel} can allow tools in advance, so ${message} must not name one. This one does, or the conversation that goes with it, so it was not sent.`,
    not_recorded: ({ message }) => `This computer could not note where ${message} came from, so it was not sent.`,
    project_untrusted: ({ message, standing = "changed" }) => `${capital(message)} was not sent. ${UNACCEPTED_WORDS[standing]}`,
    unattended_day_full: () => "As many runs as may start on this computer within 24 hours have started, so this one was left out.",
    unattended_late: () => "The computer could not give the agent the message in time, so this run was left out.",
    unattended_not_here: () => "Agents on that machine cannot be started while nobody is there.",
    unattended_off: ({ agentLabel }) => `“May be started without me”, or its part for webhooks, is switched off for ${agentLabel} in this folder, so the message was not sent.`,
    unattended_others_full: () => "As many runs from webhooks as may start on this computer within 24 hours have started, so this one was left out.",
    unattended_turns_full: () => `At most ${String(ORIGINS.unattended.maxTurns)} runs nobody is there for work on one computer at once.`,
    unattended_unanswered: ({ agentLabel }) =>
        `${agentLabel} asked something and nobody answered for ${String(ANSWER_MINUTES)} minutes, so this run was stopped. What it did until then stays, and the chat can go on.`,
    web_search_on: ({ agentLabel, message }) =>
        `${agentLabel} could search the web in this chat, so ${message} was not sent. Search is off where Neore starts the agent for such a message: quit Neore on this computer, open it again and send once more, or use a new chat. If a new chat says this too, update ${agentLabel}.`,
};

/** What the person reads when their own prompt brought Codex what a key wrote (`OriginGuard.keepsKeyWordsBack`). */
export const keyWordsKeptBack = (agentLabel: string): string =>
    `${agentLabel} takes nothing an API key wrote: it reads files on this computer without asking. This prompt brings such words, so it was not sent. Use another agent, or start a new chat with ${agentLabel}.`;

/** Why the agent does not go on with work nobody typed: the person sent the prompt themselves, so it says what they can do about it. */
export const notContinuedWords = ({ agentLabel, askingMode, searches }: Pick<RefusalContext, "agentLabel" | "askingMode"> & { searches: boolean }): string => {
    // First, since no choice of a mode gets past it.
    if (searches) {
        return `${agentLabel} could search the web in this chat, so it does not go on with work that a message nobody typed began. Write what it is to do instead.`;
    }

    return askingMode === undefined
        ? `Neore does not know in which mode ${agentLabel} asks you first, so it does not go on with work that a message nobody typed began. Write what it is to do instead.`
        : `${agentLabel} is in a mode in which it does not ask you first, so it does not go on with work that a message nobody typed began. Choose the mode ${askingMode} for this chat in the Neore window on the computer, then send again, or write what it is to do instead.`;
};

export const refusalWords = (refusal: OriginRefusal, context: RefusalContext): string =>
    REFUSAL_WORDS[refusal]({ ...context, message: context.kind === undefined ? "a message nobody typed" : ORIGINS[context.kind].words.message });

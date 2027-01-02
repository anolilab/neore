/**
 * A prompt that nobody typed, and what sent it. It carries its origin all the way: signed into the call (`devices/lib/acp-call.ts`), on the call's row, on the turn
 * (`persistentStreams.hostOrigin`), on the saved prompt (`chat/lib/attached-text.ts#promptOriginOf`), and as a mark on the session (`acpSessions.originPrompted`).
 * The computer enforces its own switch, the taint and the agent's mode (`device-core/src/acp_call.rs`, `apps/desktop/src/acp/origin-guard.ts`); what is judged here
 * comes first and is worded for the caller.
 *
 * Everything that follows from "nobody typed it" asks whether there is an origin. What differs between the kinds is said in {@link ORIGINS} alone, so a new kind
 * does not compile until it is.
 */
import { beginsWithCommand, namesCodexSkill } from "@neore/ai/utils";
import type { Infer } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import type { AgentPlace } from "../../devices/lib/state";
import { isKeyStartCapable, isUnattendedCapable, keySwitchOf, othersSwitchOf, unattendedSwitchOf } from "../../devices/lib/state";
import type { DeviceTaintSource } from "../../devices/lib/taint";
import { patchRow } from "../../lib/patch";
import type { PromptOrigin, vOriginRefusal } from "../validators";
import { NOT_SENT } from "./host-stop";
import { liveKeyOf } from "./key-origin";
import { bringsOthersText, SWITCH_NAME } from "./run-facts";
import { livePlaceOfRun } from "./run-origin";
import { ANSWER_MINUTES } from "./constants";
import { sessionOfThread } from "./sessions";

export type OriginKind = PromptOrigin["kind"];

/** The origin of a start or a send, read from its own row and never from what the caller says. */
export interface TurnOrigin extends PromptOrigin {
    /** Of a run nobody is there for, always: where the person switched it on, and until when its prompt has to leave. */
    run?: { at: AgentPlace; leaveBy: number };
    /** It makes the chat with this start. Said of a start alone. */
    startsChat?: true;
}

/** What such a text is marked with: written by whoever is behind the origin, as a web page is by whoever wrote it. */
export const ORIGIN_TAINT: ReadonlyArray<DeviceTaintSource> = ["web"];

/** Why such a prompt was refused, or its turn cut, in the words the computer signs or posts (`apps/desktop/src/acp/origin-prompts.ts`). */
export type OriginRefusal = Infer<typeof vOriginRefusal>;

type Device = Doc<"devices">;

interface OriginRules {
    /** The refusal when {@link OriginRules.maxTurns} are under way. */
    full: OriginRefusal;
    /** Whether the computer's app reads calls of this kind at all. */
    isCapable: (device: Device) => boolean;
    /** The most turns of this kind that run or wait on one computer: an agent there can hold an API key itself, and start more agents with it. The computer counts too. */
    maxTurns: number;
    /** Such a message, in the middle of a sentence. */
    message: string;
    /** Judged again when the computer takes the call: why it may not go there any more, since its switch is off or for what is behind it, or undefined. */
    refusalNow: (ctx: Pick<QueryCtx, "db" | "now">, call: { device: Device; origin: PromptOrigin; userId: string }) => Promise<OriginRefusal | undefined>;
    /** The id of its switch-on on the computer, or undefined while it is off. */
    switchOf: (device: Device, origin: TurnOrigin) => string | undefined;
}

/** The switch a run of this source goes by. */
const runSwitchOf = (device: Device, source: PromptOrigin["source"], at: AgentPlace): string | undefined =>
    bringsOthersText(source) ? othersSwitchOf(device, at) : unattendedSwitchOf(device, at);

export const ORIGINS: Readonly<Record<OriginKind, OriginRules>> = {
    api_key: {
        full: "key_turns_full",
        isCapable: isKeyStartCapable,
        maxTurns: 3,
        message: "a message from an API key",
        refusalNow: async (ctx, { device, origin, userId }) => {
            if (keySwitchOf(device) === undefined) {
                return "key_starts_off";
            }

            return (await liveKeyOf(ctx, userId, origin.id)) === null ? "key_revoked" : undefined;
        },
        switchOf: keySwitchOf,
    },
    unattended: {
        full: "unattended_turns_full",
        isCapable: isUnattendedCapable,
        maxTurns: 3,
        message: "the message of a run you were not there for",
        refusalNow: async (ctx, { device, origin, userId }) => {
            const place = await livePlaceOfRun(ctx, userId, origin);

            if (place === null) {
                return "unattended_called_off";
            }

            if (isCodexHeldBack(device, place)) {
                return "unattended_outdated";
            }

            return runSwitchOf(device, origin.source, place) === undefined ? "unattended_off" : undefined;
        },
        switchOf: (device, { run, source }) => run && source && runSwitchOf(device, source, run.at),
    },
};

/** For each, whether the agent had the prompt by then, and what the chat says. `agent_mode` comes with the computer's own sentence, which names the mode to choose. */
export const ORIGIN_REFUSALS: Readonly<Record<OriginRefusal, { reachedAgent: boolean; text: (message: string) => string }>> = {
    agent_mode: {
        reachedAgent: false,
        text: (message) => `The agent is in a mode in which it does not ask you first, so ${message} was not sent.`,
    },
    agent_mode_left: {
        reachedAgent: true,
        text: (message) => `The agent left the mode in which it asks you first while it worked on ${message}, so it was stopped.`,
    },
    agent_outdated: {
        reachedAgent: false,
        text: (message) =>
            `This version of the agent takes the names of agents and files in a message for the person's own word, so ${message} was not sent. Update the agent on the computer.`,
    },
    already_sent: {
        reachedAgent: true,
        text: (message) =>
            `The app on the computer stopped just as the agent got ${message}, so it was not sent a second time. What the agent did until then stays.`,
    },
    key_codex_refused: { reachedAgent: false, text: () => NO_KEYS_FOR_CODEX },
    key_revoked: { reachedAgent: false, text: () => "The API key was revoked, or may no longer use computer chats, before the computer took the message." },
    key_starts_not_here: { reachedAgent: false, text: () => "API keys cannot start agents on that machine." },
    key_starts_off: { reachedAgent: false, text: () => "Starts from API keys are switched off on this computer, so the message was not sent." },
    key_turns_full: { reachedAgent: false, text: () => `At most ${String(ORIGINS.api_key.maxTurns)} messages from API keys run on one computer at once.` },
    names_command: {
        reachedAgent: false,
        text: (message) =>
            `A slash command or a skill can allow tools in advance, so ${message} must not name one. This one does, or the conversation that goes with it, so it was not sent.`,
    },
    not_recorded: { reachedAgent: false, text: (message) => `The computer could not note where ${message} came from, so it was not sent.` },
    project_untrusted: {
        reachedAgent: false,
        text: (message) =>
            `The project tells coding agents to run something, or allows it in advance, in files that the person has not trusted on the computer as they are now, or that could not all be looked at, so ${message} was not sent.`,
    },
    unattended_called_off: { reachedAgent: false, text: () => "The run was called off before the computer took the message." },
    unattended_day_full: {
        reachedAgent: false,
        text: () => "As many runs as may start on this computer within 24 hours have started, so this one was left out.",
    },
    unattended_late: { reachedAgent: false, text: () => "The computer could not give the agent the message in time, so this run was left out." },
    unattended_not_here: { reachedAgent: false, text: () => "Agents on that machine cannot be started while nobody is there." },
    unattended_off: {
        reachedAgent: false,
        text: () => `“${SWITCH_NAME}”, or its part for webhooks, is switched off for this agent and folder on the computer, so the message was not sent.`,
    },
    unattended_others_full: {
        reachedAgent: false,
        text: () => "As many runs from webhooks as may start on this computer within 24 hours have started, so this one was left out.",
    },
    unattended_outdated: {
        reachedAgent: false,
        text: () => "The Neore app on the computer is too old to run Codex while nobody is there, so the message was not sent. Update it there.",
    },
    unattended_turns_full: { reachedAgent: false, text: () => "As many runs that nobody is there for as may work at once are at work on this computer." },
    unattended_unanswered: {
        reachedAgent: true,
        text: () => `The agent asked something and nobody answered for ${String(ANSWER_MINUTES)} minutes, so the run was stopped. The chat can go on.`,
    },
    web_search_on: { reachedAgent: false, text: (message) => `The agent could search the web in this chat, so ${message} was not sent.` },
};

export const originRefusalOf = (word: unknown): OriginRefusal | undefined =>
    typeof word === "string" && Object.hasOwn(ORIGIN_REFUSALS, word) ? (word as OriginRefusal) : undefined;

const CODEX = /codex/iu;

/**
 * Whether an agent is Codex, as far as can be told here: by what the person registered it under and called it. The agent's own name is known on the computer alone,
 * which judges by that.
 */
export const isCodex = (...names: (string | undefined)[]): boolean => names.some((name) => name !== undefined && CODEX.test(name));

/** Whether such a message names a command or a skill, as far as can be told before the computer judges what the agent would get. */
export const namesCommand = (text: string, agentKey: string): boolean => beginsWithCommand(text) || (isCodex(agentKey) && namesCodexSkill(text));

/**
 * Whether a run of this agent may not go to this computer: Codex reads files without asking, and only an app that says it starts Codex with web search off
 * (`codexSearchOff` in its signed manifest) gets such a run. Asked where a run is placed and again at every hand-out of its calls.
 */
export const isCodexHeldBack = (device: Pick<Doc<"devices">, "acpOffers" | "codexSearchOff">, { agentKey, folderId }: AgentPlace): boolean =>
    lacksSearchOff(device, agentKey, device.acpOffers?.find((offer) => offer.agentKey === agentKey && offer.folderId === folderId)?.agentLabel);

/** The same for an agent known by its names, such as a session's. What the person goes on with after such a run goes to no such app either. */
export const lacksSearchOff = (device: Pick<Doc<"devices">, "codexSearchOff">, ...names: (string | undefined)[]): boolean =>
    device.codexSearchOff !== true && isCodex(...names);

/** Why Codex takes nothing an API key sent, and what to do instead. The computer words it for itself (`origin-prompts.ts`). */
export const NO_KEYS_FOR_CODEX =
    "Codex takes no message from an API key: it reads files on the computer without asking, and the key would get them back in the reply. Use another agent, or type the message in the app.";

/** Whether the word a computer ends a turn with says that the agent never got its prompt. */
export const saysUnreached = (stop: unknown): boolean => {
    const refusal = originRefusalOf(stop);

    return stop === NOT_SENT || (refusal !== undefined && !ORIGIN_REFUSALS[refusal].reachedAgent);
};

export const refusalText = (refusal: OriginRefusal, kind: OriginKind): string => ORIGIN_REFUSALS[refusal].text(ORIGINS[kind].message);

/** Live turns of one person's computers read to count those of one kind among them: far more than run at once. */
const LIVE_TURNS_READ = 100;

/** The newest live turns of a person's computers, whatever began them. */
export const liveHostTurns = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<Doc<"persistentStreams">[]> => {
    const { page } = await ctx.db.persistentStreams.findMany({
        limit: LIVE_TURNS_READ,
        orderBy: [{ _creationTime: "desc" }],
        where: { producer: "host", status: { in: ["pending", "streaming"] }, userId },
    });

    return page;
};

/** The live turns of this kind on one computer: those that run, and those that wait to be taken there. `isMeant`: only those of them. */
export const originTurnsOn = async (
    ctx: Pick<QueryCtx, "db">,
    kind: OriginKind,
    userId: string,
    deviceId: Id<"devices">,
    isMeant: (origin: PromptOrigin) => boolean = () => true,
): Promise<number> => {
    const page = await liveHostTurns(ctx, userId);
    const ofKind = page.filter(({ hostOrigin }) => hostOrigin?.kind === kind && isMeant(hostOrigin));

    // More live turns than are read cannot be counted: as many as may run are taken to.
    if (page.length === LIVE_TURNS_READ) {
        return ORIGINS[kind].maxTurns;
    }

    const sessions = await Promise.all(ofKind.map(async ({ threadId }) => await sessionOfThread(ctx, threadId as Id<"threads">)));

    return sessions.filter((session) => session?.deviceId === deviceId).length;
};

/**
 * Takes back what a turn's prompt changed on the session when it was queued, now that it is known never to have reached the agent: the mark of a prompt
 * nobody typed, if this one set it, and that the conversation was handed over, if it was to go with this one. Whoever holds an API key could otherwise hold every chat
 * at the computer's window with prompts that are all refused, and the agent would never get the earlier conversation. Called for every turn that ends so
 * (`finish.ts#endHostTurn`), and for one whose computer says so only after a Stop (`finish.ts#noteLateReceipt`).
 */
export const takeBackUnreached = async (ctx: Pick<MutationCtx, "db">, stream: Doc<"persistentStreams">): Promise<void> => {
    const session = await sessionOfThread(ctx, stream.threadId as Id<"threads">);

    // A session that began after the turn is not the one the prompt was for.
    if (!session || session._creationTime > stream._creationTime) {
        return;
    }

    const marked = stream.hostOriginMarked === true && session.originPrompted === true;
    const handedOver = stream.carriesHandoff === true && session.handoffSentAt !== undefined && session.handoffSentAt >= stream._creationTime;

    if (marked || handedOver) {
        await patchRow(ctx.db, "acpSessions", session, { ...(marked && { originPrompted: undefined }), ...(handedOver && { handoffSentAt: undefined }) });
    }
};

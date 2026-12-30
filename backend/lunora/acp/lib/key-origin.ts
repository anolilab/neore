/**
 * What an API key of the person's starts or sends on their computer. Nobody typed it, so it carries its origin all the way: signed into the call
 * (`devices/lib/acp-call.ts`), on the session (`acpSessions.keyPrompted`), on the turn (`persistentStreams.hostKeyId`) and on the saved prompt. The
 * computer enforces its own switch, the taint and the agent's mode (`device-core/src/acp_call.rs`, `apps/desktop/src/acp/key-prompts.ts`); what is judged
 * here comes first and is worded for the caller.
 */
import type { Infer } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import type { DeviceTaintSource } from "../../devices/lib/taint";
import { isRecord } from "../../lib/storage-sign";
import { patchRow } from "../../lib/patch";
import type { vKeyRefusal } from "../validators";
import { sessionOfThread } from "./sessions";

/** The key behind a call, from its own row and never from what the caller says. */
export interface KeyOrigin {
    apiKeyId: string;
    name: string;
    /** The key makes the chat with this start. Said of a start alone. */
    startsChat?: true;
}

/** What a key's text is marked with: written by whoever holds the key, as a web page is by whoever wrote it. */
export const KEY_TAINT: ReadonlyArray<DeviceTaintSource> = ["web"];

/** The most turns of API keys that run or wait on one computer: an agent there can hold a key itself, and start more agents with it. The computer counts too. */
export const MAX_KEY_TURNS_PER_DEVICE = 3;

/** Why a key's prompt was refused, or its turn cut, in the words the computer signs or posts (`apps/desktop/src/acp/key-prompts.ts`). */
export type KeyRefusal = Infer<typeof vKeyRefusal>;

/** For each, whether the agent had the prompt by then, and what the chat says. `agent_mode` comes with the computer's own sentence, which names the mode to choose. */
export const KEY_REFUSALS: Readonly<Record<KeyRefusal, { reachedAgent: boolean; text: string }>> = {
    agent_mode: {
        reachedAgent: false,
        text: "The agent is in a mode in which it does not ask you first, so a message from an API key was not sent.",
    },
    agent_mode_left: {
        reachedAgent: true,
        text: "The agent left the mode in which it asks you first while it worked on a message from an API key, so it was stopped.",
    },
    key_not_recorded: { reachedAgent: false, text: "The computer could not note that the message came from an API key, so it was not sent." },
    key_revoked: { reachedAgent: false, text: "The API key was revoked, or may no longer use computer chats, before the computer took the message." },
    key_starts_not_here: { reachedAgent: false, text: "API keys cannot start agents on that machine." },
    key_starts_off: { reachedAgent: false, text: "Starts from API keys are switched off on this computer, so the message was not sent." },
    key_turns_full: { reachedAgent: false, text: `At most ${String(MAX_KEY_TURNS_PER_DEVICE)} messages from API keys run on one computer at once.` },
};

export const keyRefusalOf = (word: unknown): KeyRefusal | undefined =>
    typeof word === "string" && Object.hasOwn(KEY_REFUSALS, word) ? (word as KeyRefusal) : undefined;

/** A name the computer and the chat can show: one line, and short. */
const shownName = (name: string | undefined): string =>
    (name ?? "")
        .replaceAll(/\p{C}+/gu, " ")
        .trim()
        .slice(0, 64) || "API key";

/** Whether a key's stored permissions let it start and write to chats on a computer. Anything that cannot be read lets it do nothing. */
const mayWrite = (permissions: string | undefined): boolean => {
    try {
        const parsed: unknown = JSON.parse(permissions ?? "");
        const actions = isRecord(parsed) ? parsed.computer_chats : undefined;

        return Array.isArray(actions) && actions.includes("write");
    } catch {
        return false;
    }
};

/** The person's key as it stands on the primary now, or null when it is gone, off, past its time or without the permission. */
export const liveKeyOf = async (ctx: Pick<QueryCtx, "db" | "now">, userId: string, apiKeyId: string): Promise<KeyOrigin | null> => {
    const key = await ctx.db.apikey.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("apikey", apiKeyId), referenceId: userId } });

    return key === null || key.enabled === false || (key.expiresAt !== undefined && key.expiresAt <= ctx.now) || !mayWrite(key.permissions)
        ? null
        : { apiKeyId, name: shownName(key.name) };
};

/** Live turns of one person's computers read to count the keyed ones among them: far more than run at once. */
const LIVE_TURNS_READ = 100;

/** The live turns of API keys on one computer: those that run, and those that wait to be taken there. */
export const keyTurnsOn = async (ctx: Pick<QueryCtx, "db">, userId: string, deviceId: Id<"devices">): Promise<number> => {
    const { page } = await ctx.db.persistentStreams.findMany({
        limit: LIVE_TURNS_READ,
        orderBy: [{ _creationTime: "desc" }],
        where: { producer: "host", status: { in: ["pending", "streaming"] }, userId },
    });
    const keyed = page.filter(({ hostKeyId }) => hostKeyId !== undefined);

    // More live turns than are read cannot be counted: as many as may run are taken to.
    if (page.length === LIVE_TURNS_READ) {
        return MAX_KEY_TURNS_PER_DEVICE;
    }

    const sessions = await Promise.all(keyed.map(async ({ threadId }) => await sessionOfThread(ctx, threadId as Id<"threads">)));

    return sessions.filter((session) => session?.deviceId === deviceId).length;
};

/**
 * Takes back what a turn's prompt changed on the session when it was queued, now that it is known never to have reached the agent: the mark of an API key's
 * prompt, if this one set it, and that the conversation was handed over, if it was to go with this one. Whoever holds a key could otherwise hold every chat
 * at the computer's window with prompts that are all refused, and the agent would never get the earlier conversation. Called for every turn that ends so
 * (`finish.ts#endHostTurn`), and for one whose computer says so only after a Stop (`finish.ts#noteLateReceipt`).
 */
export const takeBackUnreached = async (ctx: Pick<MutationCtx, "db">, stream: Doc<"persistentStreams">): Promise<void> => {
    const session = await sessionOfThread(ctx, stream.threadId as Id<"threads">);

    // A session that began after the turn is not the one the prompt was for.
    if (!session || session._creationTime > stream._creationTime) {
        return;
    }

    const marked = stream.hostKeyMarked === true && session.keyPrompted === true;
    const handedOver = stream.carriesHandoff === true && session.handoffSentAt !== undefined && session.handoffSentAt >= stream._creationTime;

    if (marked || handedOver) {
        await patchRow(ctx.db, "acpSessions", session, { ...(marked && { keyPrompted: undefined }), ...(handedOver && { handoffSentAt: undefined }) });
    }
};

/** Keeps on the turn why its prompt was refused, or why the agent was stopped on it, for the caller that asks about the run. */
export const noteKeyRefusal = async (ctx: Pick<MutationCtx, "db">, stream: Doc<"persistentStreams">, refusal: KeyRefusal): Promise<void> => {
    if (stream.hostKeyId !== undefined) {
        await ctx.db.patch("persistentStreams", stream._id, { hostKeyRefusal: refusal });
    }
};

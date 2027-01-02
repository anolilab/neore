import { beginsWithCommand, isContinuePrompt } from "@neore/ai/utils";
import { LunoraError } from "lunorash/server";

import { taintOfSession } from "./session-taint";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { setActiveLeafHandler } from "../../agent/branches";
import { addMessagesHandler } from "../../agent/messages";
import { asOutsideAgentText, originTextPart, appWrittenTextPart, sentAgainTextPart } from "../../chat/lib/attached-text";
import { createHostStream } from "../../chat/streaming/persistent/host";
import { createAcpCall, type AcpCallResult } from "../../devices/lib/acp-call";
import { type DeviceTaintSource, mergeTaint } from "../../devices/lib/taint";
import { hasNotTypedMarks, type NotTypedMarks, userTextContent } from "../../lib/not-typed-text";
import type { HostContextForTurn } from "./host-context-send";
import type { PromptOrigin } from "../validators";
import { lacksSearchOff, type TurnOrigin } from "./origin";
import { touchSession } from "./sessions";
import { beginsNoWork, goesOnWithUntypedWork, UNTYPED_WORK } from "./untyped-work";

/** The saved prompt, marked by who wrote it. */
const promptContent = (
    text: string,
    by: { appWritten?: boolean; marks?: NotTypedMarks; ofKey?: boolean; origin?: PromptOrigin; sentAgainFrom?: PromptOrigin },
) => {
    if (by.origin !== undefined) {
        return [originTextPart(text, by.origin)];
    }

    if (by.sentAgainFrom !== undefined) {
        return [sentAgainTextPart(text, by.sentAgainFrom, by.marks ?? {})];
    }

    const content = by.appWritten === true ? [appWrittenTextPart(text)] : userTextContent(text, by.marks ?? {});

    return by.ofKey === true ? asOutsideAgentText({ content }).content : content;
};

/**
 * Queues one prompt for a host thread's agent (acp-agent-host.md §4.6): the signed `acp_send`, the prompt as
 * the user's message and the stream the turn will write (`accepted`), in the caller's transaction. Shared by
 * `/hosts/send` and a host worker's dispatch, so a worker's prompt travels the same signed path and nothing is
 * signed or ingested a second way. The caller has already decided the thread may take a turn now (one at a time).
 *
 * The call is created first: when it is refused (`busy`, `offline`, `ineligible`, `input_too_large`) nothing was written.
 *
 * `context` is the account guidance for the agent (`host-context-send.ts`). With text it rides in its own key of the call, never in the
 * saved message, and its digest and stamp travel on the stream until the agent's first event proves it was handed over (`ingest.ts`). A
 * computer or size that refuses it gets the same prompt again WITHOUT it: the person's message is not failed for the guidance.
 * Without text only the stamp is recorded, so later sends do not read the account again.
 */
export const queueHostTurn = async (
    ctx: MutationCtx,
    args: {
        /** The text is the app's, not typed by the person (a host worker's brief from its lead): saved as `appWrittenTextPart`. */
        appWritten?: boolean;
        /** The account guidance for the agent, or what to record when there is none to send (`text` is `""`). */
        context?: HostContextForTurn;
        /** What an agent that took the thread over is told first (`pending-handoff.ts`): sent in the call, never saved as the user's message. */
        handoff?: string;
        /** An admin acting as the person began the turn. A prompt the app wrote carries no mark that says so. */
        impersonated?: boolean;
        /** A job sends it, with nobody there. */
        isUnwatched?: boolean;
        /** The text brings words an API key wrote, under the person's name (`codex-keys.ts`): the computer gives Codex none of them. */
        keyWords?: boolean;
        /** The not-typed marks of a prompt the person did not type. */
        marks?: NotTypedMarks;
        /** What sent the prompt, when nobody typed it (`origin.ts`): saved as an outside agent's text under its name, and never as typed. */
        origin: TurnOrigin | undefined;
        /** The person runs or sends again a key's prompt that names no key: it is saved as an outside agent's still, and never as typed. */
        ofKey?: boolean;
        /** Nothing but what the owner typed, and commands they picked, is in the text: what `typed` says, or a little less. Saved as `messages.ownHere`. */
        own?: boolean;
        /** An edit or a resend of an earlier prompt: the row the new prompt hangs off (`BRANCH_ROOT` for the first), so it is saved beside the original and becomes the leaf. */
        parentMessageId?: string;
        /** The one fixed notice that files were restored (`restore-notice.ts`), sent with the call after any handoff and never saved as the user's message. */
        restoreNotice?: string;
        /** The person sends a prompt nobody typed again, or an edit of it: what sent it first, which stays on the new one. */
        sentAgainFrom?: PromptOrigin;
        session: Doc<"acpSessions">;
        /** Untrusted content the text carries; signed into the call so the computer never offers "Always allow" for the turn. */
        taintedBy?: ReadonlyArray<DeviceTaintSource>;
        text: string;
        threadId: Id<"threads">;
        /** The owner typed the text in their own sign-in: saved as `messages.typedHere`, unless anything else here says they did not. */
        typed?: boolean;
        userId: string;
    },
    now: number,
): Promise<{ error: Extract<AcpCallResult, { error: string }>["error"] } | { messageId: string; streamId: Id<"persistentStreams">; turnId: string }> => {
    const { appWritten, handoff, keyWords, ofKey, origin, parentMessageId, restoreNotice, session, taintedBy, text, threadId, userId } = args;
    const turnId = crypto.randomUUID();
    const isImpersonated = args.impersonated === true || args.marks?.impersonated === true;
    // What nobody typed stays so, also when the person sends it again.
    const hasOrigin = origin !== undefined || args.sentAgainFrom !== undefined;
    const mayBeOwn = appWritten !== true && ofKey !== true && !hasOrigin && !isImpersonated && !hasNotTypedMarks(args.marks ?? {});
    const isTyped = args.typed === true && mayBeOwn;
    const isOwn = isTyped || (args.own === true && mayBeOwn);
    // Whatever no client vouches for may hold words of others, so the computer has the agent take it as it is written: no name in it calls a command, an agent or a
    // file (`apps/desktop/src/acp/as-written.ts`, `docs/agents/acp-key-chats.md`). Looking for what others wrote would be a list of every way text gets into a box.
    // "Continue" goes on with work that may have come from words of others. It names nothing, so an agent that is up is not started again for it, which would end what it
    // left running: the computer takes it as the prompt before. An agent that is still starting has had none, so there it is taken as written, the narrower of the two.
    const isContinue = isContinuePrompt(text);
    const isAsWritten = !isOwn || handoff !== undefined || (taintedBy?.length ?? 0) > 0 || (isContinue && session.status === "starting");
    // What nobody typed, sent again by the person, and "Continue" after it go on with work the agent had to ask about, so it is to ask about them too. That only narrows,
    // so it is asked of every such text, whoever sends it and whatever their client says of it.
    const leavesUntypedWork = !hasOrigin && beginsNoWork(text, args.marks ?? {}) && (await goesOnWithUntypedWork(ctx, { parentMessageId, session, threadId }));
    const isHeldToAsking = args.sentAgainFrom !== undefined || (isContinue && leavesUntypedWork);
    // Going on with a run's work or a key's is held back from Codex as the run itself is (`origin.ts#isCodexHeldBack`).
    const device = isHeldToAsking ? await ctx.db.devices.findFirst({ where: { _id: session.deviceId } }) : null;

    if (device !== null && lacksSearchOff(device, session.agentKey, session.agentLabel)) {
        return { error: "outdated" };
    }

    // Guidance that others wrote has the whole prompt taken as written: a command of the person's goes without it, and the next message brings it.
    const isHeldBack = args.context?.tainted === true && !isAsWritten && beginsWithCommand(text);
    let carried = args.context !== undefined && args.context.text !== "" && !isHeldBack ? args.context : undefined;
    const send = async (guidance: HostContextForTurn | undefined) => {
        // What the agent took over from another thread, or was sent with an earlier turn, is in its context for as long as the session lasts.
        // Guidance with an imported skill in it marks the call too, so the computer asks before every action.
        const sessionTaint = mergeTaint(taintOfSession(session, handoff !== undefined), taintedBy, guidance?.tainted === true ? ["files"] : undefined);
        const takesAsWritten = isAsWritten || guidance?.tainted === true;
        const result = await createAcpCall(
            ctx,
            {
                deviceId: session.deviceId,
                input: {
                    sessionId: session.hostSessionId,
                    text: [handoff, restoreNotice, text].filter((part) => part !== undefined && part !== "").join("\n\n"),
                    turnId,
                    // A prompt with an origin is taken so by that alone, and may carry nothing beside itself.
                    ...(origin === undefined && takesAsWritten && { asWritten: true }),
                    ...(isHeldToAsking && { holdToAsking: true }),
                    ...(keyWords === true && { keyWords: true }),
                    // Only ever in place of the person's own standing, for which their client vouched, and which an app that does not know the key goes by.
                    ...(isContinue && !takesAsWritten && { keepStanding: true }),
                    ...(guidance && { context: guidance.text }),
                },
                kind: "acp_send",
                origin,
                taintedBy: sessionTaint,
                threadId,
                userId,
            },
            now,
        );

        return { result, sessionTaint };
    };
    let { result: call, sessionTaint } = await send(carried);

    // Refused for the guidance (too large with the prompt, a computer that cannot take it): nothing was written, so the same prompt goes again without it.
    if ("error" in call && carried && (call.error === "input_too_large" || call.error === "context_unsupported")) {
        carried = undefined;
        ({ result: call, sessionTaint } = await send(undefined));
    }

    if ("error" in call) {
        return { error: call.error };
    }

    // The session keeps it from here on (the computer does too, and refuses to let another device allow its requests): a later turn that
    // carries no taint of its own is still sent under it, and the web is not offered an allow for it.
    if (sessionTaint.length > (session.taintedBy?.length ?? 0)) {
        await ctx.db.patch("acpSessions", session._id, { taintedBy: sessionTaint });
    }

    // Before the call can leave: the agent may act on the prompt before its first word is heard here. Taken back when it never got it (`takeBackUnreached`).
    const marksSession = origin !== undefined && session.originPrompted !== true;

    if (marksSession) {
        await ctx.db.patch("acpSessions", session._id, { originPrompted: true });
    }

    const { messages } = await addMessagesHandler(ctx, {
        fromUser: true,
        messages: [
            {
                message: { content: promptContent(text, { appWritten, marks: args.marks, ofKey, origin, sentAgainFrom: args.sentAgainFrom }), role: "user" },
                // A command is no work, and it says something new only where it brought the agent the conversation.
                ...(leavesUntypedWork && (isContinue || handoff !== undefined) && { providerMetadata: UNTYPED_WORK }),
                status: "success",
            },
        ],
        ...(parentMessageId !== undefined && { parentMessageId }),
        threadId,
        ...(isOwn && !isTyped && { ownHere: true as const }),
        ...(isTyped && { typedHere: true as const }),
        userId,
    });
    const prompt = messages[0];

    if (!prompt) {
        throw new LunoraError("INTERNAL", "The prompt was not saved");
    }

    // A prompt saved beside an earlier one becomes the thread's leaf, as an edited prompt does (`saveEditedSiblingHandler`): through the agent module's own write.
    if (parentMessageId !== undefined) {
        await setActiveLeafHandler(ctx, { messageId: prompt._id as Id<"messages">, threadId });
    }

    const streamId = await createHostStream(
        ctx,
        {
            carriesHandoff: Boolean(handoff),
            carriesRestoreNotice: Boolean(restoreNotice),
            context: carried && { digest: carried.digest, stamp: carried.stamp },
            hostState: "accepted",
            impersonated: isImpersonated,
            messageId: prompt._id,
            origin: origin && { marksSession, of: origin },
            // A "Continue" counts here unless it goes on with what nobody typed: whose work else it goes on with is known on the computer alone, which says so at each call.
            ownWords: isOwn && !isAsWritten && !isHeldToAsking && carried?.tainted !== true && args.isUnwatched !== true,
            threadId,
            turnId,
            userId,
        },
        now,
    );

    // Nothing new to tell the agent: the stamp is confirmed now, so the next sends read nothing. A turn that does carry the guidance records
    // its own at the first agent event instead.
    if (args.context && args.context.text === "") {
        await ctx.db.patch("acpSessions", session._id, { contextCheckedAt: now, contextStamp: args.context.stamp });
    }

    // A session still `starting` stays so (`touchSession`): the computer holds the message until the agent opens it.
    await touchSession(ctx, session, "busy", now);

    return { messageId: prompt._id as string, streamId, turnId };
};

/**
 * The rules of the tab-wide sender (`offscreen-queue-sender.tsx`): when a queued message may go out while its chat is not on screen,
 * and what it goes out with. Pure, so every decision is tested on its own (`offscreen-queue.test.ts`).
 *
 * The mounted composer's runner (`composer-prompt-queue.tsx`) sends with the chat's own state at hand: its model, its composer mode,
 * the error of its last send. A sender without that composer sends only what it can prove is the same message, and leaves anything
 * else waiting where it is: a queued message is never sent degraded, with another model, another mode or a missing file.
 */

import { isCustomModelId, resolveRetiredModelId, staticUnsupportedModels } from "@neore/ai/models";

import type { QueuedOverrides, QueuedPrompt } from "@/features/chat/core/utils/prompt-queue";
import { threadTakesQueuedPicks } from "@/features/chat/core/utils/queued-picks-eligibility";
import { skillSlugOf } from "@/features/chat/core/utils/skill-slug";

/**
 * How many chats the sender watches at once. Each watched chat holds a live subscription (its active stream), and one socket has
 * room for 32 that the open page needs first; a few queued chats off screen is what a person has. A chat beyond the cap waits its
 * turn: it is watched once an earlier one has sent, paused, emptied or come back on screen.
 */
export const MAX_WATCHED_THREADS = 3;

/**
 * The model a send of the chat runs on when nothing else says: the agent's, else the chat's own, as `chat-context.tsx` reads it (`??`,
 * so an agent with an empty model is not skipped). Empty when the row names none: the provider then takes the model store's selection,
 * which for a chat off screen is another chat's, so the sender holds such a chat (`model-unknown`).
 */
export const chatModelOf = (thread: Pick<OffscreenThread, "activeAgent" | "model">): string =>
    resolveRetiredModelId(thread.activeAgent?.model ?? thread.model ?? "");

/** What of a chat's row the decision reads. */
export interface OffscreenThread {
    /** A chat that runs on an agent runs on its model: that is the chat's model for a send, as the composer reads it. */
    activeAgent?: { model?: string } | null;
    autoModel?: boolean;
    botId?: string | null;
    groupChat?: unknown;
    /** When the last run failed. Kept after `status` goes back to `active`, and cleared by the next run that does not fail. */
    lastRunFailedAt?: number;
    mode?: string;
    model?: string;
    multiChat?: boolean;
    runner?: string;
    /** `error`: the last reply ended in one. The row goes back to `active` a second later, so this is seen only just after the end. */
    status?: string;
    /** Whose chat it is. Only its owner's browser sends for it off screen: the failure mark below is the owner's alone to read. */
    userId?: string;
}

interface OffscreenAttachment {
    fileId?: string;
    status?: string;
}

type OffscreenHead = Pick<
    QueuedPrompt<OffscreenAttachment>,
    "attachments" | "heldAt" | "id" | "media" | "model" | "references" | "searchMode" | "steer" | "tried"
>;

/**
 * Whether the message at the head of a queue is one the sender could ever send. Anything it carries that only a composer sends
 * correctly keeps it where it is:
 * - a steer (withdrawn from its run first), a held send (a coding agent's) and a send whose answer may have been lost (`tried`);
 * - a media run (its kick-off and its placeholder are followed by the chat's provider);
 * - reference images (picked in the composer's own strip);
 * - an attachment that is not an uploaded file.
 */
export const isSendableOffscreen = (head: OffscreenHead): boolean =>
    head.steer === undefined &&
    head.media === undefined &&
    head.heldAt === undefined &&
    head.tried !== true &&
    (head.references?.length ?? 0) === 0 &&
    head.attachments.every((attachment) => attachment.status === "complete" && typeof attachment.fileId === "string" && attachment.fileId !== "");

/**
 * Whether a message queued now may be sent by the tab-wide sender. What it waits behind must be a text stream that is running
 * (`hasTextStream`, the chat's active stream: not a send that is only starting, which may be a media run): a media run has no stream
 * and the chat's row stays `active` while it generates, so a stream answer would count the run as ended and the message would start
 * beside it. That holds for a media run the composer has already started (`isMediaRunStoppable`), for one still queued ahead of it
 * (a gallery "Run again" is queued, not marked, and the composer may start it while the person leaves), and for any other message
 * ahead that the sender cannot send, which the composer starts in its own way. A media run that starts later takes the mark back
 * (`unmarkThisVisitIn`).
 */
export const queuedBehindTextReply = ({
    hasTextStream,
    isMediaRunStoppable,
    queue,
}: {
    hasTextStream: boolean;
    isMediaRunStoppable: boolean;
    queue: ReadonlyArray<OffscreenHead>;
}): boolean => hasTextStream && !isMediaRunStoppable && queue.every((queued) => isSendableOffscreen(queued));

/** A queue the sender watches: a message of this visit at its head, not paused, nothing about it that needs a composer. */
export const isOffscreenCandidate = (queue: { items: ReadonlyArray<OffscreenHead>; paused: boolean }, isThisVisit: (id: string) => boolean): boolean => {
    const [head] = queue.items;

    return head !== undefined && !queue.paused && isThisVisit(head.id) && isSendableOffscreen(head);
};

/**
 * The model and search mode a queued message goes out with, in place of the composer's. `picks`: the chat takes them at all (a
 * hosted text chat on a model a send names). A model that cannot call tools gets none of a search mode's tools and runs in Chat, as the
 * editor shows, and a message that invokes a skill runs on the skill's model, settled when the run resolves it.
 */
export const queuedOverridesFor = (
    prompt: Pick<QueuedPrompt<unknown>, "model" | "searchMode" | "text">,
    chatModel: string,
    picks: boolean,
): QueuedOverrides => {
    return {
        ...(picks && prompt.model !== undefined && { model: prompt.model }),
        ...(picks &&
            prompt.searchMode !== undefined && {
                searchMode: skillSlugOf(prompt.text) === undefined && staticUnsupportedModels.has(prompt.model ?? chatModel) ? "chat" : prompt.searchMode,
            }),
    };
};

export type OffscreenWait =
    | "anonymous"
    | "composer-mounted"
    | "custom-model"
    | "editing"
    | "goal-armed"
    | "mode"
    | "mode-saving"
    | "model-unknown"
    | "not-owner"
    | "not-sendable"
    | "not-this-visit"
    | "offline"
    | "paused"
    | "picks"
    | "runner"
    | "sending"
    | "sign-in"
    | "thread-gone"
    | "thread-unknown"
    | "unsent-settings";

const LASTING_HOLDS: ReadonlySet<OffscreenWait> = new Set(["custom-model", "mode", "model-unknown", "not-owner", "picks", "runner", "thread-gone"]);

/**
 * Holds that stay as they are while the head stays: what the chat is (a coding agent's, a custom endpoint), what the message names, the
 * composer's mode for the chat. The sender stops watching such a chat for that head, so it does not take one of the few watched places,
 * nor read the chat again on every change in the app.
 */
export const isLastingHold = (reason: OffscreenWait): boolean => LASTING_HOLDS.has(reason);

export type OffscreenDecision = { kind: "pause" } | { kind: "send"; overrides: QueuedOverrides } | { kind: "wait"; reason: OffscreenWait };

export interface OffscreenInput {
    /** The signed-in person is a guest. */
    anonymous: boolean;
    /** The composer's own mode for this chat: Audio or a media mode may be on without the chat's saved mode saying so. */
    composerMode: string;
    /** The chat's composer is mounted: it runs the queue. */
    composerMounted: boolean;
    /** The head's text is open in its chip. */
    editing: boolean;
    /** "Run until done" is armed in the composer on screen: the next send of a composer carries it, and that is not this chat's to give. */
    goalArmed: boolean;
    head: (OffscreenHead & { text: string }) | undefined;
    isThisVisit: boolean;
    /** A permission-mode save of this chat is running: a send would take the old mode. */
    modeSaving: boolean;
    mustSignIn: boolean;
    offline: boolean;
    paused: boolean;
    /** The model the person picked for this chat in the composer: held while the chat's own row names another (an unsent pick). */
    pickedModel: string | undefined;
    /** Another send of this chat has begun and its reply is not streaming yet. */
    sending: boolean;
    /** `null`: the chat could not be read (deleted, or not the person's). `undefined`: not read yet. */
    thread: OffscreenThread | null | undefined;
    /** The composer still holds this chat's unsent settings (in the model store, or parked by a split view): its next send carries them. */
    unsentSettings: boolean;
    /** Who is signed in: the sender acts for the owner of a chat alone. */
    viewerId: string | undefined;
}

/** What holds a send before the chat's own row is read: the person, the network and the queue's own state. */
const holdBeforeThread = (input: OffscreenInput): OffscreenWait | undefined => {
    const { head } = input;

    // One sender per chat: the mounted composer keeps its own queue, however the two came to overlap.
    if (input.composerMounted) {
        return "composer-mounted";
    }

    if (head === undefined || input.paused) {
        return "paused";
    }

    if (!input.isThisVisit) {
        return "not-this-visit";
    }

    if (!isSendableOffscreen(head)) {
        return "not-sendable";
    }

    // The same holds the mounted runner keeps: nothing leaves offline, under an open editor, mid-save or beside another send.
    const holds: ReadonlyArray<[boolean, OffscreenWait]> = [
        [input.offline, "offline"],
        [input.mustSignIn, "sign-in"],
        [input.anonymous, "anonymous"],
        [input.editing, "editing"],
        [input.goalArmed, "goal-armed"],
        [input.unsentSettings, "unsent-settings"],
        [input.modeSaving, "mode-saving"],
        [input.sending, "sending"],
    ];

    return holds.find(([held]) => held)?.[1];
};

/** What holds a send once the chat's row is known: a chat or a message that a composer sends differently from what is known here. */
const holdForThread = (head: OffscreenHead, thread: OffscreenThread, input: OffscreenInput): OffscreenWait | undefined => {
    const { composerMode, pickedModel } = input;

    // A failed reply is read from a mark only the owner's read carries, and an open composer would pause where this would not: in a
    // chat that is not the person's own the message waits until the chat is open.
    if (input.viewerId === undefined || thread.userId !== input.viewerId) {
        return "not-owner";
    }

    // The row names no model: the composer would take whatever the model store holds, which is not this chat's.
    if (chatModelOf(thread) === "") {
        return "model-unknown";
    }

    // A coding agent on a computer runs its own queue, with its own holds (`host-composer.tsx`).
    if (thread.runner === "host") {
        return "runner";
    }

    // A custom endpoint may be a browser-local one, which only the open page can reach, and its list is the composer's to read.
    if (isCustomModelId(thread.model)) {
        return "custom-model";
    }

    // Audio or a media mode on in the composer, or a chat that is one: that send is not a text turn, and its settings belong to the composer.
    if (composerMode !== "text" || (thread.mode !== undefined && thread.mode !== "text")) {
        return "mode";
    }

    // A model picked in the composer and not yet saved on the chat: its next send carries the pick, and this one would not.
    if (pickedModel !== undefined && resolveRetiredModelId(pickedModel) !== chatModelOf(thread)) {
        return "unsent-settings";
    }

    // The message names a model or a search mode the chat no longer takes (Auto, a bot, an agent): the composer would send it on the
    // chat's own, and that is not what was queued.
    if ((head.model !== undefined || head.searchMode !== undefined) && !threadTakesQueuedPicks(thread, "text")) {
        return "picks";
    }

    return undefined;
};

/**
 * What the sender does with a chat whose reply has ended. The order is the mounted runner's: what holds a send comes first, then
 * what pauses the queue (a reply that ended in an error), then the send.
 */
export const decideOffscreenSend = (input: OffscreenInput): OffscreenDecision => {
    const { head, thread } = input;
    const held = holdBeforeThread(input);

    if (held !== undefined) {
        return { kind: "wait", reason: held };
    }

    if (head === undefined || thread === undefined) {
        return { kind: "wait", reason: "thread-unknown" };
    }

    if (thread === null) {
        return { kind: "wait", reason: "thread-gone" };
    }

    const heldByThread = holdForThread(head, thread, input);

    if (heldByThread !== undefined) {
        return { kind: "wait", reason: heldByThread };
    }

    // The reply ended in an error: the queue waits for the person, as it does when the chat is on screen. Its row goes back to
    // `active` a second after the end, so the failure is read from the mark that stays (`lastRunFailedAt`) as well as the status.
    if (thread.status === "error" || thread.lastRunFailedAt !== undefined) {
        return { kind: "pause" };
    }

    return { kind: "send", overrides: queuedOverridesFor(head, chatModelOf(thread), true) };
};

/**
 * What the sender has seen of a chat's reply, kept per chat: whether it has seen the reply running, and when it began to watch. A
 * reply is over when the chat's active stream was seen and has gone, or, for the first message only, when the first answer after
 * the watch began says there is none: the reply can end while the person is still leaving the chat. After the sender's own send the
 * new reply has to be seen first, since the answer in hand is from before it.
 */
export interface ReplyWatch {
    /** The sender has sent into this chat since it began to watch it. */
    readonly hasSent: boolean;
    readonly seenRunning: boolean;
    /** The reply last seen running: another id is a new reply (a "Run until done" chat runs round after round). */
    readonly streamId?: string;
    readonly watchedSince: number;
}

export interface ActiveStreamRead {
    /** When the answer arrived (`dataUpdatedAt`). */
    at: number;
    /** `undefined` until the chat's active stream has answered; `null` for none. */
    stream: { streamId?: string } | null | undefined;
}

/** The watch after `read`; whether the reply the queue waited for has ended by it; whether `read` shows a reply not seen before. */
export const advanceWatch = (watch: ReplyWatch, read: ActiveStreamRead): { ended: boolean; newReply: boolean; watch: ReplyWatch } => {
    if (read.stream === undefined) {
        return { ended: false, newReply: false, watch };
    }

    if (read.stream !== null) {
        return {
            ended: false,
            newReply: read.stream.streamId !== watch.streamId,
            watch: { ...watch, seenRunning: true, streamId: read.stream.streamId },
        };
    }

    return { ended: watch.seenRunning || (!watch.hasSent && read.at >= watch.watchedSince), newReply: false, watch };
};

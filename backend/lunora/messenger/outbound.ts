/**
 * An owner-initiated message to the chat a connection was paired in (`notifications/messenger-delivery.ts`).
 *
 * Unlike a reply (`respond.ts`), nothing here answers an inbound message, so every rule is re-read at send time: the
 * connection must still be the owner's, active, one-to-one and paired to the same contact and chat the send was
 * scheduled for. The senders are plain text only and report a fixed reason; they never log or return what the platform
 * said (it can quote the request) or the bot token (Telegram carries it in the URL).
 */
import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { FETCH_TIMEOUT_SHORT_MS, fetchWithDeadline } from "../lib/fetch-timeout";
import type { DeliveryPlatform } from "./delivery-target";
import { isDeliverable, isDeliveryPlatform } from "./delivery-target";

/** The paired chat a send was scheduled for; a changed pairing refuses it. */
export interface PairedChat {
    connectionId: Id<"messengerConnections">;
    platform: DeliveryPlatform;
    platformChatId: string;
    platformUserId: string;
    userId: string;
}

export type SendOutcome = { reason: string; status: "failed" | "refused" | "retry" } | { status: "sent" };

const TOKEN_KEYS: Record<DeliveryPlatform, string> = { slack: "slack_bot_token", telegram: "telegram_bot_token" };

/** Rate limits and server errors are worth one more try; anything else the platform answered is final. */
const classify = (status: number): SendOutcome =>
    status === 429 || status >= 500 ? { reason: `http_${status}`, status: "retry" } : { reason: `http_${status}`, status: "failed" };

/**
 * Whether an answer says `ok: true`. Reading the body can fail on the wire (a timeout, a reset): that rejects, and the caller's
 * catch turns it into a final failure, since the platform may already have the message. A body that is not JSON, or says anything
 * but `true`, is a final refusal.
 */
const answeredOk = async (response: Response): Promise<boolean> => {
    const body = await response.text();

    try {
        return (JSON.parse(body) as { ok?: boolean } | null)?.ok === true;
    } catch {
        return false;
    }
};

const sendTelegram = async (token: string, chatId: string, text: string): Promise<SendOutcome> => {
    const response = await fetchWithDeadline(`https://api.telegram.org/bot${token}/sendMessage`, {
        // No preview: the platform would fetch the link and show whatever the page says about itself.
        body: JSON.stringify({ chat_id: chatId, link_preview_options: { is_disabled: true }, text }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
        timeoutMs: FETCH_TIMEOUT_SHORT_MS,
    });

    if (!response.ok) {
        // Letting go of the body is best effort: the status is known, and a body that cannot be cancelled must not change what it means.
        await response.body?.cancel().catch(() => undefined);

        return classify(response.status);
    }

    // The Bot API can answer 200 with `ok: false`: only `ok` is read, never its description.
    return (await answeredOk(response)) ? { status: "sent" } : { reason: "rejected", status: "failed" };
};

/** Slack reads `&`, `<` and `>` in `text` as markup (`<https://x|y>` is a link, `<!here>` a mention): they go out as entities. */
const escapeSlack = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const sendSlack = async (token: string, chatId: string, text: string): Promise<SendOutcome> => {
    const response = await fetchWithDeadline("https://slack.com/api/chat.postMessage", {
        body: JSON.stringify({ channel: chatId, mrkdwn: false, text: escapeSlack(text), unfurl_links: false, unfurl_media: false }),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        method: "POST",
        timeoutMs: FETCH_TIMEOUT_SHORT_MS,
    });

    if (!response.ok) {
        // Letting go of the body is best effort: the status is known, and a body that cannot be cancelled must not change what it means.
        await response.body?.cancel().catch(() => undefined);

        return classify(response.status);
    }

    // Slack answers 200 with `ok: false` for its own refusals; the error name is not kept.
    return (await answeredOk(response)) ? { status: "sent" } : { reason: "rejected", status: "failed" };
};

/** Whether the connection is still the one the send was scheduled for. */
const samePairing = (connection: Awaited<ReturnType<typeof readConnection>>, target: PairedChat): boolean =>
    connection !== null &&
    connection.userId === target.userId &&
    connection.platform === target.platform &&
    connection.platformUserId === target.platformUserId &&
    connection.platformChatId === target.platformChatId &&
    isDeliverable(connection);

const readConnection = async (ctx: Pick<ActionCtx, "runQuery">, connectionId: Id<"messengerConnections">) =>
    await ctx.runQuery(internal.messenger.functions.getConnectionById, { connectionId });

interface Prepared {
    message: string;
    token: string;
}

/** Every read a send needs, ending in the text; a refusal when the pairing or the key is not as scheduled. A failed read rejects. */
const prepare = async (ctx: Pick<ActionCtx, "runQuery">, target: PairedChat, text: (() => Promise<string>) | string): Promise<Prepared | SendOutcome> => {
    if (!isDeliveryPlatform(target.platform) || !samePairing(await readConnection(ctx, target.connectionId), target)) {
        return { reason: "pairing_changed", status: "refused" };
    }

    const keys = await ctx.runQuery(internal.auth.functions.getDecryptedMessengerKeysQuery, { userId: target.userId });
    const token = keys[TOKEN_KEYS[target.platform]];

    if (!token) {
        return { reason: "no_key", status: "refused" };
    }

    // Reading the keys takes a moment: a pairing reset or a new contact in between sends nothing.
    if (!samePairing(await readConnection(ctx, target.connectionId), target)) {
        return { reason: "pairing_changed", status: "refused" };
    }

    // A text that depends on the world (whether a chat may still be named) is composed here, after the last check, so it reads
    // as late as it can before the send.
    return { message: typeof text === "string" ? text : await text(), token };
};

/**
 * Sends `text` to the paired chat. The connection is read before the keys and again after them, right before the send;
 * either read that no longer matches refuses it (final). A read that fails, or a send that fails, never throws: the outcome
 * carries a fixed reason, and only a transient one is worth the one retry.
 */
export const sendToPairedChat = async (ctx: Pick<ActionCtx, "runQuery">, target: PairedChat, text: (() => Promise<string>) | string): Promise<SendOutcome> => {
    let ready: Prepared | SendOutcome;

    try {
        ready = await prepare(ctx, target, text);
    } catch {
        // A read that failed (the connection, the keys, the thread lock): transient, so it takes the one bounded retry. Its text is
        // not kept: it can carry a URL or a credential.
        return { reason: "read_failed", status: "retry" };
    }

    if ("status" in ready) {
        return ready;
    }

    try {
        return await (target.platform === "slack" ? sendSlack : sendTelegram)(ready.token, target.platformChatId, ready.message);
    } catch (error) {
        // The error's name only: a failed fetch can name the URL, which holds the Telegram token. Final, not retried: the request may have
        // reached the platform and only its answer been lost, and neither platform is given a key that would make a second POST safe, so a
        // retry could announce the run twice. A rate limit and a server error, which say the message was not taken, are the retried ones.
        return { reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network", status: "failed" };
    }
};

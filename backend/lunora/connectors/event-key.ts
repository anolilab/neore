/**
 * The one key every inbound item is known by: `provider:account:object:id:event`, for example a Gmail
 * message that was received. It is the fire key a watcher claims an occurrence with (`claimOnce`), so a
 * re-polled or redelivered item starts a run once.
 *
 * Each part is percent-encoded before it is joined, so a `:` inside an id can never make two different
 * items spell the same key, and two accounts never collide because the account is part of it.
 */
export interface InboundEvent {
    /** The connection the item arrived through: the stable id of the person's grant, never an address typed by anyone. */
    account: string;
    /** What happened to the object: `received`. */
    event: string;
    /** The provider's id of the object. */
    id: string;
    /** What kind of thing it is: `message`. */
    object: string;
    /** `gmail`. */
    provider: string;
}

export const normalizedEventKey = ({ account, event, id, object, provider }: InboundEvent): string =>
    [provider, account, object, id, event].map((part) => encodeURIComponent(part)).join(":");

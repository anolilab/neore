/** A round trip longer than this is a stalled request, not a measure of the route: it is dropped rather than shown. */
const MAX_RELAY_RTT_MS = 30_000;

/**
 * The round trip a page reports for its own last heartbeat. It is unsigned and only shown to the owner, so a value that is not a whole
 * number of milliseconds in range is dropped (`undefined`), never an error: a heartbeat must not fail for a figure on a screen.
 */
export const relayRttOf = (value: number | undefined): number | undefined =>
    value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= MAX_RELAY_RTT_MS ? value : undefined;

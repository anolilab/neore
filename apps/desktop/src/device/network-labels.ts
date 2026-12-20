import type { NetworkTier } from "./types";

/** A server's network tier in words, in the add form, the server rows and the confirmations. */
export const NETWORK_LABELS: Record<NetworkTier, string> = {
    dependencies: "Common dependencies only",
    off: "Off",
    on: "On",
};

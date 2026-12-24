/** A user's token for a Git host, or why there is none. `renew` asks for a new one after the host refused this one. */
export type HostTokenOutcome = { accessToken: string; renew: () => Promise<HostTokenOutcome> } | { problem: "expired" | "not_connected" | "unavailable" };

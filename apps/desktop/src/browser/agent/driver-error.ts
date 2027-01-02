/** Why something could not be done in a page, in words of ours for the agent. Nothing of the page or the protocol is in it. */
export class DriverError extends Error {}

export const CHANGED = "The page changed, so nothing more was done. Read it again.";

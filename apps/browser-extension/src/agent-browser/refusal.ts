/* eslint-disable max-classes-per-file -- the two ways a call ends without being done, always told apart together */
/** Why a call is not done, in our own words: the agent reads them. */
export class Refusal extends Error {}

/** The person said no, or nothing. */
export class Denial extends Error {
    public constructor(public readonly reason: "denied" | "stopped" | "timeout") {
        super(reason);
    }
}

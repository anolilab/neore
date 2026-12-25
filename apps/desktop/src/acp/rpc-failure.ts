/** A JSON-RPC error whose words are this app's own, so they may be sent to an agent. */
export class RpcFailure extends Error {
    public constructor(
        public readonly code: number,
        message: string,
    ) {
        super(message);
    }
}

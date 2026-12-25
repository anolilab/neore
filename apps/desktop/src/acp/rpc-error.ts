/** An error a JSON-RPC peer reported, or one the host answers with. */
export const METHOD_NOT_FOUND = -32_601;
export const INTERNAL_ERROR = -32_603;
export const INVALID_PARAMS = -32_602;
/** The protocol's own code: the peer withdrew the request (`$/cancel_request`) before it was answered. */
export const REQUEST_CANCELLED = -32_800;

export class RpcError extends Error {
    public readonly code: number;

    /** The agent's structured detail, unvalidated: read only the fields you check. */
    public readonly data: unknown;

    public constructor(code: number, message: string, data?: unknown) {
        super(message);
        this.name = "RpcError";
        this.code = code;
        this.data = data;
    }
}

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

/** ACP's "Resource not found": a request named a session the agent does not hold. */
export const RESOURCE_NOT_FOUND = -32_002;

const SESSION_GONE_WORDS = /\b(?:unknown|no such|invalid|missing) session\b|\bsession\b[^.]{1,40}\b(?:not found|does not exist|doesn't exist|expired|closed|gone|unknown)\b/iu;

/**
 * An error to a prompt that says the agent no longer holds the session (the code ACP defines for it, or the words agents use for it before
 * they send that code): nothing can run in it again, so it ends. Any other error is that one turn's.
 */
export const sessionGone = (error: RpcError): boolean => error.code === RESOURCE_NOT_FOUND || SESSION_GONE_WORDS.test(error.message);

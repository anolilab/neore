/**
 * A header value shorter than this is no credential to the proxy (`acp/mcp-proxy.ts#withoutCredentials`). Blanking it could garble a result, and would tell it: an
 * agent that has a tool repeat every number of four digits sees which one is gone. So a shorter one is not taken for a header an agent asks for
 * (`acp/secret-requests.ts`).
 */
export const MIN_SECRET_CHARS = 8;

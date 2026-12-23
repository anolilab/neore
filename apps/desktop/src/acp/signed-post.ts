/**
 * The one way the main process sends a request the core signs (`DeviceCore.signTurn`) to the backend: the payload and its signature as the body, to the
 * configured endpoint only (a redirect would resend the signed body elsewhere, so none is followed), with a deadline. The turn posts, the fork-hold
 * questions (`ingest.ts`) and the gateway token's mint and revoke (`gateway-token.ts`) all go through it; what each does with the answer is its own.
 */

export interface SignedPostOptions {
    fetch?: typeof fetch;
    /** `DeviceCore.signTurn`. */
    sign: (payload: string) => string;
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Signs `payload` and posts it to `url`. Rejects on a network error, a deadline, a redirect or a core that will not sign. */
export const postSigned = async (options: SignedPostOptions, url: URL, payload: string, timeoutMs: number): Promise<Response> =>
    await (options.fetch ?? fetch)(url, {
        body: JSON.stringify({ payload, signature: options.sign(payload) }),
        headers: { "content-type": "application/json" },
        method: "POST",
        // The signed body goes to the configured endpoint only: a redirect would resend it elsewhere.
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
    });

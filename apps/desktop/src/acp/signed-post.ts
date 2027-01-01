/**
 * The one way the main process sends a request the core signs (`DeviceCore.signTurn`) to the backend: the payload and its signature as the body, to the
 * configured endpoint only (a redirect would resend the signed body elsewhere, so none is followed), with a deadline. The turn posts, the fork-hold
 * questions (`ingest.ts`) and the gateway token's mint and revoke (`gateway-token.ts`) all go through it; what each does with the answer is its own.
 */

import { readCapped } from "./capped-body";

/** An answer here is a few short fields, at most the notice of a removal: one past this is not the backend's. */
const MAX_ANSWER_BYTES = 16 * 1024;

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

/**
 * Whether an answer proves that the account removed `deviceId`: it brings the backend's notice, and `holds` (`DeviceCore.removalNoticeHolds`) finds it signed
 * with that device's own secret. Nothing else does: not a bare 401, and not a body that says so without the signature.
 */
export const provesRemoval = (
    { error, payload, signature }: Record<string, unknown>,
    deviceId: string,
    holds: (deviceId: string, payload: string, signature: string) => boolean,
): boolean => error === "device_removed" && typeof payload === "string" && typeof signature === "string" && holds(deviceId, payload, signature);

/** The fields of an answer. None for one that cannot be read, is too large or is no JSON object (a proxy's error page): its status alone says something then. */
export const answerFields = async (response: Response): Promise<Record<string, unknown>> => {
    try {
        const body: unknown = JSON.parse(await readCapped(response, MAX_ANSWER_BYTES));

        return isRecord(body) ? body : {};
    } catch {
        return {};
    }
};

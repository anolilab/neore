/**
 * The device wire format. Everything that crosses the page between the backend
 * and the native shell's Rust core is a JSON `payload` STRING plus
 * `signature = hex(HMAC-SHA256(secret, DOMAIN + payload))`.
 *
 * Signing the exact string (rather than a re-serialised object) means neither
 * side needs canonical JSON: the verifier checks the bytes it received and only
 * then parses them. The domain prefix keeps a signed result from being replayed
 * as a call, a manifest, a progress report, the end of a background command (`devices/wake.ts`), a load report (`devices/lib/load.ts`), a turn post (`acp/http.ts`), a request to the device upload route (`acp/upload-http.ts`) a question about the computer's worktrees (`acp/worktree-state.ts`), a request of a machine paired by code (`devices/service-http.ts`), a post about a shared preview (`acp/preview-http.ts`), a report of what its coding agents used (`agent-usage/http.ts`), the notice that the computer was removed (`devices/lib/removal-notice.ts`) or a files ticket. The Rust half is `packages/device-core/src/envelope.rs`;
 * `signing.test.ts` pins a vector both sides share.
 *
 * The secret is 32 random bytes as 64 hex characters, used as the HMAC key in
 * that ASCII form on both sides.
 */
import { bytesToHex, hmacSha256Hex, timingSafeEqual } from "../../lib/crypto";

export type DeviceSigningDomain =
    | "agent_usage"
    | "call"
    | "files"
    | "job_end"
    | "load"
    | "manifest"
    | "preview"
    | "progress"
    | "removed"
    | "result"
    | "service"
    | "turn"
    | "upload"
    | "worktree_state";

const HEX_64 = /^[0-9a-f]{64}$/u;

const domainPrefix = (domain: DeviceSigningDomain): string => `neore-device:${domain}:v1\n`;

export const generateDeviceSecret = (): string => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

export const isDeviceSecret = (value: string): boolean => HEX_64.test(value);

/** The shape of every signature (`hex(HMAC-SHA256)`); a caller checks it before anything is looked up. */
export const isDeviceSignature = (value: string): boolean => HEX_64.test(value);

export const signDevicePayload = async (secret: string, domain: DeviceSigningDomain, payload: string): Promise<string> =>
    await hmacSha256Hex(secret, domainPrefix(domain) + payload);

export const verifyDevicePayload = async (secret: string, domain: DeviceSigningDomain, payload: string, signature: string): Promise<boolean> => {
    if (!isDeviceSignature(signature)) {
        return false;
    }

    return timingSafeEqual(await signDevicePayload(secret, domain, payload), signature);
};

/**
 * Parses a verified payload and checks it names the expected kind and device.
 * `null` for anything else — the caller answers with one generic refusal.
 */
export const parseSignedPayload = (payload: string, kind: DeviceSigningDomain, deviceId: string): Record<string, unknown> | null => {
    let parsed: unknown;

    try {
        parsed = JSON.parse(payload);
    } catch {
        return null;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return null;
    }

    const record = parsed as Record<string, unknown>;

    return record.v === 1 && record.kind === kind && record.deviceId === deviceId ? record : null;
};

/** Whether a device-stamped time is within `windowMs` of `now`, either side (clock skew). */
export const isFreshTimestamp = (value: unknown, now: number, windowMs: number): value is number =>
    typeof value === "number" && Number.isFinite(value) && Math.abs(now - value) <= windowMs;

/** The stable `data.code` of a refusal caused by the computer's clock. */
export const DEVICE_CLOCK_SKEW_CODE = "DEVICE_CLOCK_SKEW";

/**
 * A plain-language sentence for a signed time outside the window, naming the clock and how far off it is. The signature
 * already verified, so the device is the right one and its time is simply wrong.
 */
export const clockSkewData = (deviceTime: number, now: number): { code: string; direction: "ahead" | "behind"; minutes: number } => {
    return {
        code: DEVICE_CLOCK_SKEW_CODE,
        direction: deviceTime > now ? "ahead" : "behind",
        minutes: Math.max(1, Math.round(Math.abs(now - deviceTime) / 60_000)),
    };
};

export const clockSkewMessage = (deviceTime: number, now: number): string => {
    const { direction, minutes } = clockSkewData(deviceTime, now);

    return `This computer's clock is about ${minutes} minutes ${direction === "ahead" ? "ahead of" : "behind"} the server's, so its signed messages are refused. Set the date and time to update automatically, then try again.`;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Caps text at `maxBytes` of UTF-8 without splitting a character. The device
 * caps too; this is the backend's own, which never trusts the device's count.
 */
export const capUtf8 = (text: string, maxBytes: number): { text: string; truncated: boolean } => {
    const bytes = encoder.encode(text);

    if (bytes.length <= maxBytes) {
        return { text, truncated: false };
    }

    let end = maxBytes;

    // Back off continuation bytes (10xxxxxx) so the cut lands on a boundary.
    while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
        end -= 1;
    }

    return { text: decoder.decode(bytes.subarray(0, end)), truncated: true };
};

export const utf8Length = (text: string): number => encoder.encode(text).length;

/**
 * A computer's load warnings, sent with its heartbeat: three booleans signed by its Rust core under the `load` domain
 * (`packages/device-core/src/engine/load_report.rs`). Display only, for the owner's own screens: nothing here reaches
 * an agent. A report that cannot be trusted is read as no warning and never fails the heartbeat.
 */
import { isFreshTimestamp, parseSignedPayload, verifyDevicePayload } from "./signing";

export interface LoadWarnings {
    highCpu: boolean;
    lowDisk: boolean;
    lowMemory: boolean;
}

export interface SignedLoadReport {
    payload: string;
    signature: string;
}

/**
 * The warnings a report raises, `undefined` for none. The signature is checked only for a report that raises one, so a
 * healthy computer costs its heartbeat no key decryption; `secret` is read only then.
 */
export const readLoadWarnings = async (
    report: SignedLoadReport | undefined,
    { deviceId, now, secret, windowMs }: { deviceId: string; now: number; secret: () => Promise<string>; windowMs: number },
): Promise<LoadWarnings | undefined> => {
    if (report === undefined) {
        return undefined;
    }

    const parsed = parseSignedPayload(report.payload, "load", deviceId);

    if (!parsed || !isFreshTimestamp(parsed.issuedAt, now, windowMs)) {
        return undefined;
    }

    const warnings: LoadWarnings = { highCpu: parsed.highCpu === true, lowDisk: parsed.lowDisk === true, lowMemory: parsed.lowMemory === true };

    if (!warnings.highCpu && !warnings.lowDisk && !warnings.lowMemory) {
        return undefined;
    }

    try {
        return (await verifyDevicePayload(await secret(), "load", report.payload, report.signature)) ? warnings : undefined;
    } catch {
        return undefined;
    }
};

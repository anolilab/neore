import type { SettingsView } from "../types";

/** What the last failed save of each guidance switch said, by target (`"computer"` or a server's device id): one switch's failure never replaces another's. */
export class GuidanceFailures {
    private readonly messages = new Map<string, string>();

    public clear(target: string): void {
        this.messages.delete(target);
    }

    public message(target: string): string | undefined {
        return this.messages.get(target);
    }

    public set(target: string, message: string): void {
        this.messages.set(target, message);
    }
}

/** A failure as shown beside its switch: after a failed save the settings could not be read either, so the switch itself may be wrong. */
export const failureText = (message: string, unverified: boolean): string =>
    unverified ? `${message} The switch may not show what is saved: refresh to check.` : message;

/** What switching guidance on is confirmed under: the pairing's epoch, and for a server its own. */
export interface ConfirmedUnder {
    pairing: number;
    server?: number;
}

/**
 * The epochs read before the person is asked, or `undefined` when there are none to read (the settings are not loaded, or the server is
 * not in them): the confirmation must not open then, since an enable without an epoch would be accepted under any pairing. Zero is an epoch.
 */
export const confirmationEpochs = (settings: Pick<SettingsView, "hosts" | "pairingEpoch"> | null, deviceId?: string): ConfirmedUnder | undefined => {
    if (settings === null) {
        return undefined;
    }

    if (deviceId === undefined) {
        return { pairing: settings.pairingEpoch };
    }

    const host = settings.hosts.find((candidate) => candidate.deviceId === deviceId);

    return host === undefined ? undefined : { pairing: settings.pairingEpoch, server: host.guidanceEpoch };
};

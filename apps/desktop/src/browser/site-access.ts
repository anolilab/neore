/**
 * What the person has let sites do, for as long as the app runs: the camera and the microphone per site and profile, the logins they
 * chose to keep, and the addresses they opened in spite of a certificate the system does not trust. Memory only; nothing here is written down.
 */
export interface MediaAccess {
    camera: boolean;
    microphone: boolean;
}

interface Login {
    password: string;
    username: string;
}

const NONE: MediaAccess = { camera: false, microphone: false };

const keyOf = (...parts: string[]): string => parts.join("\n");

const forgetUnder = (kept: Map<string, unknown> | Set<string>, start: string): void => {
    for (const key of kept.keys()) {
        if (key.startsWith(`${start}\n`)) {
            kept.delete(key);
        }
    }
};

export class SiteAccess {
    /** The fingerprint of the one certificate that was accepted for an address (`certificate.ts`). */
    private readonly certificates = new Map<string, string>();

    private readonly logins = new Map<string, Login>();

    private readonly media = new Map<string, MediaAccess>();

    /** The certificates the person said no to, each at its address. */
    private readonly refusedCertificates = new Set<string>();

    public mediaOf(profile: string, origin: string): MediaAccess {
        return this.media.get(keyOf(profile, origin)) ?? NONE;
    }

    public allowMedia(profile: string, origin: string, access: MediaAccess): void {
        const before = this.mediaOf(profile, origin);

        this.media.set(keyOf(profile, origin), { camera: before.camera || access.camera, microphone: before.microphone || access.microphone });
    }

    public revokeMedia(profile: string, origin: string): void {
        this.media.delete(keyOf(profile, origin));
    }

    public login(profile: string, server: string, realm: string): Login | undefined {
        return this.logins.get(keyOf(profile, server, realm));
    }

    public keepLogin(profile: string, server: string, realm: string, login: Login): void {
        this.logins.set(keyOf(profile, server, realm), login);
    }

    public forgetLogin(profile: string, server: string, realm: string): void {
        this.logins.delete(keyOf(profile, server, realm));
    }

    public certificateOf(profile: string, address: string): string | undefined {
        return this.certificates.get(keyOf(profile, address));
    }

    public isCertificateRefused(profile: string, address: string, fingerprint: string): boolean {
        return this.refusedCertificates.has(keyOf(profile, address, fingerprint));
    }

    public refuseCertificate(profile: string, address: string, fingerprint: string): void {
        this.refusedCertificates.add(keyOf(profile, address, fingerprint));
    }

    /** What the site was given under a certificate that was checked is not for a server that was not. */
    public trustCertificate(profile: string, address: string, fingerprint: string): void {
        this.distrustCertificate(profile, address);
        this.certificates.set(keyOf(profile, address), fingerprint);
    }

    /** Nor the other way round. */
    public distrustCertificate(profile: string, address: string): void {
        this.certificates.delete(keyOf(profile, address));
        this.revokeMedia(profile, address);
        forgetUnder(this.logins, keyOf(profile, address));
    }

    /** The profile's data is being cleared. */
    public forgetProfile(profile: string): void {
        for (const kept of [this.certificates, this.logins, this.media, this.refusedCertificates]) {
            forgetUnder(kept, profile);
        }
    }
}

export const siteAccess = new SiteAccess();

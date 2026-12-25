/**
 * What the person has let sites do, for as long as the app runs: the camera and the microphone per site and profile, and the logins
 * they chose to keep. Memory only; nothing here is written down.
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

export class SiteAccess {
    private readonly logins = new Map<string, Login>();

    private readonly media = new Map<string, MediaAccess>();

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

    /** The profile's data is being cleared. */
    public forgetProfile(profile: string): void {
        for (const map of [this.logins, this.media]) {
            for (const key of map.keys()) {
                if (key.startsWith(`${profile}\n`)) {
                    map.delete(key);
                }
            }
        }
    }
}

export const siteAccess = new SiteAccess();

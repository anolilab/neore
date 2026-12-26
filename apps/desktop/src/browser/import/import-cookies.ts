/**
 * Copies the person's login for ONE site from another browser on this computer into one profile of the panel. The person names the
 * browser, the site and the profile, and confirms them in a native dialog before anything is opened; the system then asks for the
 * browser's own key. Only the local device window can start it, and nothing about it leaves this computer: a result is a count.
 */
import type { CookiesSetDetails, Session } from "electron";

import { addressToUrl, isLocalHost } from "../address.js";
import { isProfileId, PERSON_PROFILE } from "../profile.js";
import type { SiteCookie } from "./read-cookies.js";
import { cookieHosts, CookieImportError } from "./read-cookies.js";
import type { CookieSource } from "./sources.js";

export interface ImportRequest {
    profile: string;
    site: string;
    sourceId: string;
}

export interface ImportResult {
    imported: number;
    site: string;
    /** Cookies the panel would not take (expired, or broken in the other browser). */
    skipped: number;
}

export interface ImportIo {
    /** A native question with Cancel as its default. */
    confirm: (question: { accept: string; detail: string; message: string }) => Promise<boolean>;
    now: () => number;
    /** How the person knows a profile. */
    profileLabel: (profile: string) => string;
    read: (source: CookieSource, site: string) => Promise<SiteCookie[]>;
    session: (profile: string) => Pick<Session, "cookies">;
    sources: () => CookieSource[];
}

const LEADING_DOT = /^\./u;
const TRAILING_DOT = /\.$/u;
/** Two or more labels, the last of them no number: a name, not an address or a pattern. */
const SITE = /^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z][a-z\d-]*[a-z\d]$/u;

/**
 * `co.uk`, `com.au`: registries, not somebody's domain, for which no cookie exists. Only names known to be registries: one that is missing
 * makes the question say too much, and one too many (`gmx.de`) too little.
 */
const SHARED_SUFFIX = /^(?:ac|co|com|edu|gov|net|org)\.[a-z]{2}$/u;

/** The site's own host from what the person typed, or undefined for anything but a web site's name. */
export const siteOf = (typed: string): string | undefined => {
    const host = addressToUrl(typed)?.hostname.replace(TRAILING_DOT, "");

    return host === undefined || isLocalHost(host) || !SITE.test(host) ? undefined : host;
};

const detailsOf = (cookie: SiteCookie): CookiesSetDetails => {
    const host = cookie.host.replace(LEADING_DOT, "");

    return {
        ...(cookie.host.startsWith(".") && { domain: cookie.host }),
        ...(cookie.expires !== undefined && { expirationDate: cookie.expires }),
        httpOnly: cookie.httpOnly,
        name: cookie.name,
        path: cookie.path,
        sameSite: cookie.sameSite,
        secure: cookie.secure,
        url: `${cookie.secure ? "https" : "http"}://${host}${cookie.path.startsWith("/") ? cookie.path : "/"}`,
        value: cookie.value,
    };
};

export const readImportRequest = (value: unknown): ImportRequest => {
    const { profile, site, sourceId } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;

    if (typeof site !== "string" || typeof sourceId !== "string" || !isProfileId(profile)) {
        throw new TypeError("the import request is invalid");
    }

    return { profile, site, sourceId };
};

export class CookieImporter {
    private isRunning = false;

    /** The round of the panel's sign-outs an import belongs to: one that a sign-out overtook writes nothing. */
    private round = 0;

    private writing: Promise<unknown> | undefined;

    public constructor(private readonly io: ImportIo) {}

    /** The browsers to choose from: an id and a name, never where they keep their data. */
    public sources(): { id: string; label: string }[] {
        return this.io.sources().map(({ id, label }) => {
            return { id, label };
        });
    }

    /** Stops an import that is under way before it writes a cookie, and waits for one that is writing. */
    public async abandon(): Promise<void> {
        this.round += 1;
        await this.writing;
    }

    /** Undefined when the person said no. Throws only words of ours. */
    public async run(request: ImportRequest): Promise<ImportResult | undefined> {
        const site = siteOf(request.site);

        if (site === undefined) {
            throw new CookieImportError("Enter one web site, for example github.com.");
        }

        const source = this.io.sources().find((candidate) => candidate.id === request.sourceId);

        if (source === undefined) {
            throw new CookieImportError("That browser is no longer there.");
        }

        if (this.isRunning) {
            throw new CookieImportError("Another import is still running.");
        }

        this.isRunning = true;

        try {
            return await this.copy(source, site, request.profile);
        } finally {
            this.isRunning = false;
        }
    }

    private async copy(source: CookieSource, site: string, profile: string): Promise<ImportResult | undefined> {
        const { round } = this;
        const label = this.io.profileLabel(profile);
        // A login is often a cookie of the parent domain, which goes to every address under it: the person has to know how far it reaches.
        const reach = cookieHosts(site)
            .filter((host) => host.startsWith("."))
            .map((host) => host.slice(1))
            .findLast((host) => host.includes(".") && !SHARED_SUFFIX.test(host));
        const consequence =
            profile === PERSON_PROFILE
                ? "You will be signed in there in the browser panel."
                : `Whatever ${label} does there in the browser panel, it does as you, with everything your account may do.`;
        const agreed = await this.io.confirm({
            accept: "Copy the login",
            detail: [
                `From ${source.label}, into the profile “${label}”.`,
                `This is the login ${site} uses. Many sites share one login between all their addresses, so it can also sign in on every other address ending in ${reach ?? site}.`,
                consequence,
                "The cookies stay on this computer. Your system may ask for the key they are encrypted with.",
            ].join("\n\n"),
            message: `Copy your login for ${site}?`,
        });

        if (!agreed) {
            return undefined;
        }

        const cookies = await this.io.read(source, site);

        if (round !== this.round) {
            throw new CookieImportError("This computer's pairing changed, so the login was not copied.");
        }

        const now = this.io.now() / 1000;
        const live = cookies.filter((cookie) => cookie.expires === undefined || cookie.expires > now);

        const { cookies: store } = this.io.session(profile);
        const writing = Promise.allSettled(
            live.map(async (cookie) => {
                await store.set(detailsOf(cookie));
            }),
        );

        this.writing = writing;

        const results = await writing;
        const imported = results.filter((result) => result.status === "fulfilled").length;

        if (imported === 0) {
            throw new CookieImportError(`${source.label} has no login for ${site}. Enter the address exactly as you use it there, for example with “www.”.`);
        }

        await store.flushStore();

        return { imported, site, skipped: cookies.length - imported };
    }
}

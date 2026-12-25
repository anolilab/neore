/**
 * Reads one site's cookies out of another browser's store. Only the rows a browser would send to that site are selected, so nothing
 * of any other site is ever read, decrypted or held. The values are the person's logins: they stay in this process, on their way into
 * one profile of the panel, and appear in no error, log or window.
 */
import { createDecipheriv, createHash, pbkdf2Sync, randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { CookieSource } from "./sources.js";

export interface SiteCookie {
    /** Seconds since the epoch; absent for one that ends with the browser's session. */
    expires?: number;
    /** The host as the store keeps it: a leading dot means its subdomains too. */
    host: string;
    httpOnly: boolean;
    name: string;
    path: string;
    sameSite: "lax" | "no_restriction" | "strict" | "unspecified";
    secure: boolean;
    value: string;
}

/** What went wrong, in words for the person. Never carries text from the store or the keychain. */
export class CookieImportError extends Error {}

const MAX_COOKIES = 300;

/** The host names whose cookies a browser sends to `site`: the site itself, and each parent domain with a leading dot. */
export const cookieHosts = (site: string): string[] => {
    const labels = site.split(".");

    return [site, ...labels.slice(0, -1).map((_, index) => `.${labels.slice(index).join(".")}`)];
};

const CHROMIUM_EPOCH_SECONDS = 11_644_473_600;
const HOST_HASH_BYTES = 32;
/** From this version of the store on, each value starts with a hash of its host. */
const HOST_HASH_VERSION = 24;

/** The key Chromium derives from the password it keeps in the system's secret store. */
const chromiumKey = (password: string, platform: NodeJS.Platform): Buffer => pbkdf2Sync(password, "saltysalt", platform === "darwin" ? 1003 : 1, 16, "sha1");

const decrypt = (encrypted: Uint8Array, key: Buffer): Buffer => {
    const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));

    return Buffer.concat([decipher.update(encrypted), decipher.final()]);
};

/** On Linux a browser without a secret service encrypts with this fixed password (`v10`); with one, with its own (`v11`). */
const LINUX_FIXED_PASSWORD = "peanuts";

export const decryptChromiumValue = (
    encrypted: Uint8Array,
    { hasHostHash, host, password, platform }: { hasHostHash: boolean; host: string; password: () => string; platform: NodeJS.Platform },
): string => {
    const scheme = Buffer.from(encrypted.subarray(0, 3)).toString("latin1");

    if (scheme !== "v10" && scheme !== "v11") {
        throw new CookieImportError("That browser encrypts its cookies in a way that cannot be read here.");
    }

    const key = chromiumKey(platform === "linux" && scheme === "v10" ? LINUX_FIXED_PASSWORD : password(), platform);
    let plain: Buffer;

    try {
        plain = decrypt(encrypted.subarray(3), key);
    } catch {
        throw new CookieImportError("The cookies could not be decrypted with the key the system gave.");
    }

    if (!hasHostHash) {
        return plain.toString("utf8");
    }

    // The hash ties a value to its host: one that does not match was moved here from another site's row.
    if (!plain.subarray(0, HOST_HASH_BYTES).equals(createHash("sha256").update(host).digest())) {
        throw new CookieImportError("A cookie does not belong to its site; nothing was imported.");
    }

    return plain.subarray(HOST_HASH_BYTES).toString("utf8");
};

type Row = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const number = (value: unknown): number => (typeof value === "bigint" || typeof value === "number" ? Number(value) : 0);

const SAME_SITE = new Map<number, SiteCookie["sameSite"]>([
    [0, "no_restriction"],
    [1, "lax"],
    [2, "strict"],
]);

const placeholders = (hosts: ReadonlyArray<string>): string => hosts.map(() => "?").join(", ");

const chromiumCookies = (database: DatabaseSync, hosts: string[], password: () => string, platform: NodeJS.Platform): SiteCookie[] => {
    const meta = database.prepare("SELECT CAST(value AS INTEGER) AS version FROM meta WHERE key = 'version'").get() as Row | undefined;
    const version = number(meta?.version);
    // A partitioned cookie belongs to one site inside another; it means nothing outside that pair.
    const rows = database
        .prepare(
            `SELECT host_key, name, value, encrypted_value, path, expires_utc / 1000000 AS expires, is_secure, is_httponly, samesite FROM cookies
             WHERE host_key IN (${placeholders(hosts)}) AND top_frame_site_key = '' LIMIT ${String(MAX_COOKIES)}`,
        )
        .all(...hosts) as Row[];

    return rows.map((row) => {
        const host = text(row.host_key);
        const encrypted = row.encrypted_value instanceof Uint8Array ? row.encrypted_value : new Uint8Array();
        // Seconds since 1601, divided in the store: its microseconds are more than a number holds exactly.
        const expires = number(row.expires);

        return {
            ...(expires > 0 && { expires: expires - CHROMIUM_EPOCH_SECONDS }),
            host,
            httpOnly: number(row.is_httponly) === 1,
            name: text(row.name),
            path: text(row.path),
            sameSite: SAME_SITE.get(number(row.samesite)) ?? "unspecified",
            secure: number(row.is_secure) === 1,
            value:
                encrypted.length === 0
                    ? text(row.value)
                    : decryptChromiumValue(encrypted, { hasHostHash: version >= HOST_HASH_VERSION, host, password, platform }),
        };
    });
};

/** Newer versions of Firefox keep the expiry in milliseconds. */
const MILLISECONDS_FROM = 100_000_000_000;

const firefoxCookies = (database: DatabaseSync, hosts: string[]): SiteCookie[] => {
    // `originAttributes` is set for containers, private windows and partitioned cookies: none of them is the site's plain cookie.
    const rows = database
        .prepare(
            `SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite FROM moz_cookies
             WHERE host IN (${placeholders(hosts)}) AND originAttributes = '' LIMIT ${String(MAX_COOKIES)}`,
        )
        .all(...hosts) as Row[];

    return rows.map((row) => {
        const expiry = number(row.expiry);

        return {
            ...(expiry > 0 && { expires: expiry >= MILLISECONDS_FROM ? expiry / 1000 : expiry }),
            host: text(row.host),
            httpOnly: number(row.isHttpOnly) === 1,
            name: text(row.name),
            path: text(row.path),
            sameSite: SAME_SITE.get(number(row.sameSite)) ?? "unspecified",
            secure: number(row.isSecure) === 1,
            value: text(row.value),
        };
    });
};

export interface ReadCookiesOptions {
    /** The app's own folder for the copy of the store. */
    folder: string;
    /** The browser's password from the system's secret store, which asks the person. Called at most once, and only when a value needs it. */
    password: (source: Extract<CookieSource, { kind: "chromium" }>) => Promise<string>;
    platform: NodeJS.Platform;
}

/** Empties the folder a copy waits in: what a crash left behind. */
export const clearCookieCopies = (folder: string): void => {
    try {
        rmSync(folder, { force: true, recursive: true });
    } catch {
        // Something holds a file there. It must not keep the app from starting or quitting; the next start tries again.
    }
};

/** Whether any of the site's rows needs the password, so the person is not asked by the keychain for nothing. */
const needsPassword = (database: DatabaseSync, hosts: string[], platform: NodeJS.Platform): boolean => {
    const rows = database
        .prepare(`SELECT encrypted_value FROM cookies WHERE host_key IN (${placeholders(hosts)}) AND top_frame_site_key = '' LIMIT ${String(MAX_COOKIES)}`)
        .all(...hosts) as Row[];

    return rows.some(
        ({ encrypted_value: value }) =>
            value instanceof Uint8Array && value.length > 0 && !(platform === "linux" && Buffer.from(value.subarray(0, 3)).toString("latin1") === "v10"),
    );
};

/** One site's cookies from one browser. The store is copied first: the browser may be running and holds it open. */
export const readCookies = async (source: CookieSource, site: string, options: ReadCookiesOptions): Promise<SiteCookie[]> => {
    const folder = path.join(options.folder, randomUUID());
    const copy = path.join(folder, "store");
    const hosts = cookieHosts(site);
    let database: DatabaseSync | undefined;

    try {
        await mkdir(folder, { mode: 0o700, recursive: true });
        await copyFile(source.file, copy);

        // What the browser has not yet folded into the main file.
        for (const suffix of ["-journal", "-wal"]) {
            if (existsSync(`${source.file}${suffix}`)) {
                // eslint-disable-next-line no-await-in-loop -- two small files, in order
                await copyFile(`${source.file}${suffix}`, `${copy}${suffix}`);
            }
        }

        database = new DatabaseSync(copy);

        if (source.kind === "firefox") {
            return firefoxCookies(database, hosts);
        }

        const password = needsPassword(database, hosts, options.platform) ? await options.password(source) : "";

        return chromiumCookies(database, hosts, () => password, options.platform);
    } catch (error) {
        if (error instanceof CookieImportError) {
            throw error;
        }

        // The cause can quote the file's path or its content.
        throw new CookieImportError("That browser's cookies could not be read.");
    } finally {
        database?.close();

        try {
            await rm(folder, { force: true, recursive: true });
        } catch {
            // Tried again at the quit and at the next start. The error would name the folder, and hide what the read found.
        }
    }
};

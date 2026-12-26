import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ImportIo } from "./import-cookies";
import { CookieImporter, readImportRequest, siteOf } from "./import-cookies";
import type { SiteCookie } from "./read-cookies";
import { cookieHosts, readCookies } from "./read-cookies";
import type { CookieSource } from "./sources";
import { cookieSources } from "./sources";

const place = { root: "" };

/** Encrypts as Chromium does, so the reader is tested against its format and not against itself. */
const encrypt = (value: string, host: string, password: string, iterations: number, scheme: "v10" | "v11"): Buffer => {
    // oxlint-disable-next-line sonarjs/encryption-secure-mode -- the mode Chromium stores cookies in
    const cipher = createCipheriv("aes-128-cbc", pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1"), Buffer.alloc(16, " "));

    return Buffer.concat([Buffer.from(scheme), cipher.update(Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from(value)])), cipher.final()]);
};

interface Stored {
    encrypted: Buffer;
    expires?: bigint;
    host: string;
    name: string;
    partition?: string;
}

const chromiumStore = (cookies: Stored[]): CookieSource => {
    const file = path.join(place.root, "Cookies");
    const database = new DatabaseSync(file);

    database.exec(`CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');
        CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER,
            is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, top_frame_site_key TEXT)`);

    for (const { encrypted, expires = 0n, host, name, partition = "" } of cookies) {
        database.prepare("INSERT INTO cookies VALUES (?, ?, '', ?, '/', ?, 1, 1, 1, ?)").run(host, name, encrypted, expires, partition);
    }

    database.close();

    return {
        file,
        id: "Test/Default",
        kind: "chromium",
        label: "Test (Default)",
        storage: { linux: "test", mac: { account: "Test", service: "Test Safe Storage" } },
    };
};

const read = async (source: CookieSource, site: string, platform: NodeJS.Platform, password = vi.fn(async () => "pw")) => {
    const folder = path.join(place.root, "copies");
    const cookies = await readCookies(source, site, { folder, password, platform });

    // The copy of the store never outlives the read.
    expect(readdirSync(folder)).toEqual([]);

    return { cookies, password };
};

beforeEach(() => {
    place.root = mkdtempSync(path.join(tmpdir(), "neore-cookies-"));
});

afterEach(() => {
    rmSync(place.root, { force: true, recursive: true });
});

describe("the cookies of one site", () => {
    it("are the ones a browser would send there, and no other site's", () => {
        expect(cookieHosts("app.example.com")).toEqual(["app.example.com", ".app.example.com", ".example.com"]);
    });

    it("are read and decrypted from a Chromium store, and nothing else in it is", async () => {
        const mac = (value: string, host: string): Buffer => encrypt(value, host, "pw", 1003, "v10");
        const source = chromiumStore([
            { encrypted: mac("one", ".example.com"), expires: 13_400_000_000_000_000n, host: ".example.com", name: "sid" },
            { encrypted: mac("two", "app.example.com"), host: "app.example.com", name: "host" },
            { encrypted: mac("three", "other.example.com"), host: "other.example.com", name: "elsewhere" },
            // Not even readable: an attempt to decrypt another site's row would throw.
            { encrypted: Buffer.from("v20garbage"), host: ".bank.example", name: "bank" },
            { encrypted: mac("four", ".example.com"), host: ".example.com", name: "partitioned", partition: "https://top.example" },
        ]);
        const { cookies } = await read(source, "app.example.com", "darwin");

        expect(cookies).toEqual([
            { expires: 1_755_526_400, host: ".example.com", httpOnly: true, name: "sid", path: "/", sameSite: "lax", secure: true, value: "one" },
            { host: "app.example.com", httpOnly: true, name: "host", path: "/", sameSite: "lax", secure: true, value: "two" },
        ]);
    });

    it("ask the system for a key only when a value needs it", async () => {
        const { cookies, password } = await read(
            chromiumStore([{ encrypted: encrypt("x", ".a.example", "peanuts", 1, "v10"), host: ".a.example", name: "n" }]),
            "a.example",
            "linux",
        );

        expect(cookies[0]?.value).toBe("x");
        expect(password).not.toHaveBeenCalled();
    });

    it.each([
        ["another key", encrypt("x", ".a.example", "other", 1003, "v10")],
        ["a newer scheme", Buffer.from("v20abcdefghijklmnop")],
        ["a row moved from another site", encrypt("x", ".b.example", "pw", 1003, "v10")],
    ])("are refused whole with %s, in words that repeat nothing", async (_name, encrypted) => {
        await expect(read(chromiumStore([{ encrypted, host: ".a.example", name: "n" }]), "a.example", "darwin")).rejects.toThrow(
            /^(?:That browser|The cookies|A cookie)[^/]+$/u,
        );
    });

    it("are read from Firefox, without its containers and with either kind of expiry", async () => {
        const file = path.join(place.root, "cookies.sqlite");
        const database = new DatabaseSync(file);

        database.exec(`CREATE TABLE moz_cookies (host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER, originAttributes TEXT);
            INSERT INTO moz_cookies VALUES ('.a.example', 'seconds', '1', '/', 1900000000, 1, 0, 2, ''), ('a.example', 'millis', '2', '/', 1900000000000, 0, 0, 256, ''),
                ('.a.example', 'container', '3', '/', 1900000000, 1, 0, 0, '^userContextId=2')`);
        database.close();

        const { cookies } = await read({ file, id: "Firefox/x", kind: "firefox", label: "Firefox (x)" }, "a.example", "linux");

        expect(cookies.map(({ expires, name, sameSite, value }) => [name, value, expires, sameSite])).toEqual([
            ["seconds", "1", 1_900_000_000, "strict"],
            ["millis", "2", 1_900_000_000, "unspecified"],
        ]);
    });
});

describe("the browsers to choose from", () => {
    it("are found by their folders, and Chromium's not on Windows", () => {
        const chrome = path.join(place.root, "Library/Application Support/Google/Chrome");
        const firefox = path.join(place.root, "AppData/Roaming/Mozilla/Firefox");

        for (const folder of [
            path.join(chrome, "Default/Network"),
            path.join(chrome, "Profile 2"),
            path.join(chrome, "System Profile"),
            path.join(firefox, "p1"),
        ]) {
            mkdirSync(folder, { recursive: true });
        }

        for (const file of [
            path.join(chrome, "Default/Network/Cookies"),
            path.join(chrome, "Profile 2/Cookies"),
            path.join(chrome, "System Profile/Cookies"),
            path.join(firefox, "p1/cookies.sqlite"),
        ]) {
            writeFileSync(file, "");
        }

        writeFileSync(
            path.join(firefox, "profiles.ini"),
            "[General]\nVersion=2\n[Profile0]\r\nName=work\r\nIsRelative=1\r\nPath=p1\r\n[Profile1]\nName=gone\nPath=p2\n",
        );

        expect(cookieSources({ home: place.root, platform: "darwin" }).map(({ label }) => label)).toEqual([
            "Google Chrome (Default)",
            "Google Chrome (Profile 2)",
        ]);
        expect(cookieSources({ home: place.root, platform: "win32" }).map(({ label }) => label)).toEqual(["Firefox (work)"]);
    });
});

describe("copying a login", () => {
    const cookie = (name: string, host: string, extra: Partial<SiteCookie> = {}): SiteCookie => {
        return { host, httpOnly: true, name, path: "/", sameSite: "lax", secure: true, value: `${name}-secret`, ...extra };
    };

    const createImporter = (cookies: SiteCookie[], agreed = true) => {
        const set = vi.fn(async (details: { name: string }) => {
            if (details.name === "broken") {
                throw new Error("Failed to set cookie broken-secret");
            }

            await Promise.resolve();
        });
        const io = {
            confirm: vi.fn(async () => await agreed),
            now: () => 1_800_000_000_000,
            profileLabel: (profile: string) => (profile === "person" ? "You" : "Researcher"),
            read: vi.fn(async () => await cookies),
            session: vi.fn(() => {
                return { cookies: { flushStore: async () => await undefined, set } };
            }),
            sources: () => [{ file: "/secret/path", id: "Firefox/x", kind: "firefox", label: "Firefox (x)" }],
        };

        return { importer: new CookieImporter(io as unknown as ImportIo), io, set };
    };

    it("asks first, and opens nothing on a no", async () => {
        const { importer, io } = createImporter([cookie("sid", ".a.example")], false);

        await expect(importer.run({ profile: "agent-a1", site: "docs.a.example", sourceId: "Firefox/x" })).resolves.toBeUndefined();
        expect(io.confirm).toHaveBeenCalledWith(
            expect.objectContaining({ detail: expect.stringMatching(/“Researcher”.*every other address ending in a\.example\..*as you/su), message: "Copy your login for docs.a.example?" }),
        );
        expect(io.read).not.toHaveBeenCalled();
        expect(io.session).not.toHaveBeenCalled();
    });

    it("writes nothing once the pairing it was asked under is over", async () => {
        const { importer, io, set } = createImporter([cookie("sid", ".a.example")]);

        io.confirm.mockImplementationOnce(async () => {
            await importer.abandon();

            return true;
        });

        await expect(importer.run({ profile: "person", site: "a.example", sourceId: "Firefox/x" })).rejects.toThrow("pairing changed");
        expect(set).not.toHaveBeenCalled();

        // One asked for after it goes through.
        await expect(importer.run({ profile: "person", site: "a.example", sourceId: "Firefox/x" })).resolves.toMatchObject({ imported: 1 });
    });

    it("is waited for while it writes", async () => {
        const { importer, set } = createImporter([cookie("sid", ".a.example")]);
        const gate = { finish: () => {} };
        const abandoned = vi.fn();

        set.mockImplementationOnce(
            async () =>
                await new Promise<void>((resolve) => {
                    gate.finish = resolve;
                }),
        );

        const running = importer.run({ profile: "person", site: "a.example", sourceId: "Firefox/x" });

        await vi.waitFor(() => expect(set).toHaveBeenCalled());

        const waiting = (async () => {
            await importer.abandon();
            abandoned();
        })();

        await Promise.resolve();

        expect(abandoned).not.toHaveBeenCalled();

        gate.finish();
        await Promise.all([running, waiting]);

        expect(abandoned).toHaveBeenCalled();
    });

    it.each([
        ["mail.example.com", "example.com"],
        ["shop.example.co.uk", "example.co.uk"],
        ["example.com", "example.com"],
        ["mail.gmx.de", "gmx.de"],
    ])("says how far the login of %s reaches: %s", async (site, reach) => {
        const { importer, io } = createImporter([], false);

        await importer.run({ profile: "person", site, sourceId: "Firefox/x" });
        expect(io.confirm).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining(`every other address ending in ${reach}.`) }));
    });

    it("sets what is still valid in the chosen profile, and answers with counts alone", async () => {
        const { importer, io, set } = createImporter([
            cookie("sid", ".a.example"),
            cookie("__Host-x", "a.example"),
            cookie("old", ".a.example", { expires: 1 }),
            cookie("broken", ".a.example"),
        ]);

        await expect(importer.run({ profile: "person", site: "https://a.example/login", sourceId: "Firefox/x" })).resolves.toEqual({
            imported: 2,
            site: "a.example",
            skipped: 2,
        });
        expect(io.session).toHaveBeenCalledWith("person");
        expect(set.mock.calls[0]?.[0]).toMatchObject({ domain: ".a.example", url: "https://a.example/" });
        // A cookie for one host only must not be widened to its subdomains.
        expect(set.mock.calls[1]?.[0]).not.toHaveProperty("domain");
    });

    it("says so, without a value, when there is nothing to copy", async () => {
        const { importer } = createImporter([cookie("broken", ".a.example")]);

        await expect(importer.run({ profile: "person", site: "a.example", sourceId: "Firefox/x" })).rejects.toThrow(/has no login for a\.example/u);
    });

    it("tells the window which browsers there are, not where", () => {
        expect(createImporter([]).importer.sources()).toEqual([{ id: "Firefox/x", label: "Firefox (x)" }]);
    });

    it.each(["", "com", "localhost:3000", "192.168.1.1", "8.8.8.8", "[::1]", "two words", "*.example.com"])("takes one web site, not %j", (typed) => {
        expect(siteOf(typed)).toBeUndefined();
    });

    it("refuses a request that names no profile", () => {
        expect(() => readImportRequest({ profile: "../person", site: "a.example", sourceId: "x" })).toThrow("invalid");
        expect(() => readImportRequest(null)).toThrow("invalid");
    });
});

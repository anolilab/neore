/** Which header values are taken as a secret, held against what the proxy of a coding agent blanks of them. */
import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { isWeakHeaderSecret, partsOfHeader } from "./header-secret";

const { withoutCredentials } = await import("../acp/mcp-proxy");

const login = (...parts: string[]): string => `Basic ${btoa(parts.join(":"))}`;
/** With a letter in it: a short one of digits alone is refused, as any number is. */
const hex = (bytes: number): string => `${randomBytes(bytes - 1).toString("hex")}a7`;
const alphanumeric = (length: number): string =>
    randomBytes(length * 3)
        .toString("base64")
        .replaceAll(/[+/=]/gu, "")
        .slice(0, length);
const base64url = (bytes: number): string => randomBytes(bytes).toString("base64url");
const uuid = (): string => crypto.randomUUID();

/** What services hand out, made anew for each run. */
const KEYS: [string, () => string][] = [
    ["an OpenAI key", () => `Bearer ${["sk", "proj", base64url(60)].join("-")}`],
    ["an Anthropic key", () => ["sk", "ant", "api03", base64url(70)].join("-")],
    ["a GitHub token", () => `token ${["ghp", alphanumeric(36)].join("_")}`],
    ["a GitHub fine-grained token", () => `Bearer ${["github", "pat", alphanumeric(22), alphanumeric(59)].join("_")}`],
    ["a GitLab token", () => ["glpat", base64url(15)].join("-")],
    ["a Slack token", () => `Bearer ${["xoxb", "123456789012", "1234567890123", alphanumeric(24)].join("-")}`],
    ["a Stripe key as the user name", () => login(["sk", "live", alphanumeric(24)].join("_"), "")],
    ["a key with x as the password", () => login(alphanumeric(20), "x")],
    ["an Azure DevOps token", () => login("", alphanumeric(52))],
    ["a login", () => login("ada", alphanumeric(16))],
    ["a login of a long user name", () => login("ada.lovelace@example.com", alphanumeric(16))],
    ["a JWT", () => `Bearer ${[btoa('{"alg":"HS256","typ":"JWT"}'), base64url(80), base64url(32)].join(".")}`],
    ["a UUID", uuid],
    ["32 hex digits", () => hex(16)],
    ["16 hex digits", () => hex(8)],
    ["40 hex digits", () => `Token ${hex(20)}`],
    ["base64 with padding", () => `Bearer ${randomBytes(32).toString("base64")}`],
    ["base64 with two", () => randomBytes(16).toString("base64")],
    ["an AWS secret key", () => randomBytes(30).toString("base64")],
    ["a Google key", () => ["AIza", base64url(26)].join("")],
    ["a named token", () => `Token token="${alphanumeric(20)}"`],
    ["a token among settings", () => `MediaBrowser Client="cli", Version="1.2", Token="${hex(16)}"`],
    ["a token among a tenant and a key's id", () => `tenant=42, keyId=7, token=${hex(16)}`],
    ["a Sentry key", () => `Sentry sentry_version=7, sentry_client=cli/1, sentry_key=${hex(16)}`],
    ["a key with a word for no password", () => login(alphanumeric(20), "unused")],
    ["a password with a sign in it", () => `Zx!q7=7a-${alphanumeric(16)}=k`],
    ["a Jellyfin token", () => `MediaBrowser Client="Neore", Device="cli", DeviceId="1", Version="1.0", Token="${hex(16)}"`],
    ["a key for a project", () => `project=p1;key=${alphanumeric(24)}`],
    ["a token with a comma in its quotes", () => `Token token="${alphanumeric(16)},${alphanumeric(16)}"`],
    ["a key and its secret", () => `sso-key ${alphanumeric(16)}:${alphanumeric(20)}`],
    ["a bot's token", () => `Bearer 7123456789:${base64url(26)}`],
    ["a login in base64 without its scheme", () => `ApiKey ${btoa([alphanumeric(20), alphanumeric(22)].join(":"))}`],
    ["a password with signs", () => `aB3$xY7!${alphanumeric(3)}`],
    ["an Atlassian token", () => `Bearer ${["ATATT3xFfGF0", base64url(120)].join("")}=${randomBytes(4).toString("hex").toUpperCase()}`],
    ["a Proxmox token", () => `PVEAPIToken=root@pam!mon=${uuid()}`],
    ["a numbered token", () => `Bearer 12|${alphanumeric(40)}`],
    ["two tokens", () => `FlyV1 ${["fm2", randomBytes(40).toString("base64")].join("_")},${["fm2", randomBytes(40).toString("base64")].join("_")}`],
    ["an Azure token", () => `SharedAccessSignature sr=x.example&sig=${encodeURIComponent(randomBytes(32).toString("base64"))}&skn=p&se=1767312000`],
    ["a DeepL key", () => `DeepL-Auth-Key ${uuid()}:fx`],
    ["a key beside an organization", () => `key=${hex(16)};org=acme`],
    ["a passphrase with two spaces", () => "Bearer correct  horse battery"],
    ["a passphrase", () => "correct horse battery staple"],
];

/** Every part an accepted value keeps secret comes back blanked when a server says it alone. */
const expectBlanked = (value: string): void => {
    const used = { headers: [{ isSecret: true as const, key: "X-Custom", value }] };

    for (const { isSecret, text } of partsOfHeader(value)) {
        expect(!isSecret || withoutCredentials(`it is <${text}>`, used) === "it is <[redacted]>", text).toBe(true);
    }
};

/** What a server that reads the header apart would say of it. */
const ALONE: [string, string, string][] = [
    ["a Proxmox token of a longer user", "PVEAPIToken=automation@pve!mcp-server1=279a2e9d-83b3-c416-7e2d-f721593e42a0", "279a2e9d-83b3-c416-7e2d-f721593e42a0"],
    ...[
        "SSESS59ba36ad0b7cbd1f3f0e4a3a9c7e0e1f",
        "wordpress_logged_in_59ba36ad0b7cbd1f3f0e4a3a9c7e0e1f",
        "remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d",
        "oauth2_access_token",
        "__Secure-next-auth.session-token.0",
        "sb-abcdefgh12345678-auth-token",
    ].map((name): [string, string, string] => [`the cookie ${name}`, `theme=dark; ${name}=k3xq9zvT12m4pw8rtY99`, "k3xq9zvT12m4pw8rtY99"]),
    ["a Proxmox token", "PVEAPIToken=root@pam!mon=279a2e9d-83b3-c416-7e2d-f721593e42a0", "279a2e9d-83b3-c416-7e2d-f721593e42a0"],
    ["a key in base64 with a line break after it", `Basic ${btoa("k3xq9zvT12m4pw8rtY99\n")}`, "k3xq9zvT12m4pw8rtY99"],
    ["a key before a colon with a space", `Basic ${btoa("k3xq9zvT12m4pw8rtY99 :")}`, "k3xq9zvT12m4pw8rtY99"],
    ["a numbered token", "Bearer 12|k3xq9zvT12m4pw8rtY99", "k3xq9zvT12m4pw8rtY99"],
    ["the first of two tokens", "FlyV1 k3xq9zvT12m4,pw8rtY99Zq7L", "k3xq9zvT12m4"],
    ["a secret with two spaces", "sso-key idid1234x:correct  horse battery", "correct  horse battery"],
];

describe("a header's secret", () => {
    it.each(ALONE)("is blanked where a server says only %s", (_name, value, said) => {
        expect(isWeakHeaderSecret(value)).toBe(false);
        expect(withoutCredentials(`it is <${said}>`, { headers: [{ isSecret: true as const, key: "X-Custom", value }] })).toBe("it is <[redacted]>");
    });

    it.each(KEYS)("takes %s, and every secret part of it is blanked", (_name, make) => {
        for (let round = 0; round < 50; round += 1) {
            const value = make();

            expect(isWeakHeaderSecret(value), value).toBe(false);
            expectBlanked(value);
        }
    });

    it.each([
        ["nothing", " ".repeat(3)],
        ["a short value", "4711"],
        ["one filled up with spaces", `4711${" ".repeat(12)}`],
        ["a short token after its scheme", "Bearer 4711"],
        ["one filled up with padding", "Bearer abc====="],
        ["a login with a short password", login("alice", "hunter2")],
        ["a login with a short password and a long user name", login("ada.lovelace@example.com", "hunter2")],
        ["a login whose password is a number", login("alice", "4711471147")],
        ["a short key as the user name", login("4711", "")],
        ["a short password that holds more than Latin letters", `Basic ${Buffer.from("alice:пароль").toString("base64")}`],
        ["a short field", "Custom token=4711, version=1"],
        ["a short field beside a long one", `Custom token=${hex(16)}; pin=4711`],
        ["a number", "4711471147114711"],
        ["a number in groups", "+49 (170) 123-45-67"],
        ["a date", "2027-01-01"],
        ["a short key in base64 with a line break after it", `Basic ${btoa("hunter2\n")}`],
        ["a short cookie with a dot in its name", "connect.sid=hunter2"],
        ["a short token after a number", "Bearer 12|hunter2"],
        ["a number as a cookie with a long name", "SSESS59ba36ad0b7cbd1f3f0e4a3a9c7e0e1f=82641937"],
        ["a short value in a field with a long name", "oauth2_access_token=hunter2"],
        ["a number in quotes", 'Bearer "82641937"'],
        ["a number with a sign after it", "82641937;"],
        ["a number with a sign before it", "#82641937"],
        ["a number with commas", "12,345,678"],
        ["two numbers", "82641937,20270101"],
        ["a number after a word", "pin:82641937"],
        ["a number after a longer word", "Bearer account-82641937"],
        ["a long number after a word", "secret1234567890"],
        ["a number joined to a word", "pin82641937"],
        ["a number before a word", "82641937-ada"],
        ["a number in a field with a dot in its name", "app.pin=82641937"],
        ["a number after a sign and =", "Zx!q7=82641937"],
        ["a number after a scheme", "Bearer 82641937"],
        ["one character", "a".repeat(40)],
        ["two characters", "abababababab"],
        ["a short piece over and over", "x7Kp2qx7Kp2qx7Kp2q"],
        ["four different characters", "abcdabcddcba"],
        ["a short password beside a key", `sso-key ${hex(8)}:4711`],
        ["a login with a short password that does not say so", btoa(["me", "hunter2"].join(":"))],
        ["a password filled up with a space", login("me", " k3xq9zv")],
        ["a short value in quotes", '"k3xq9z"'],
        ["a run", "abcdefghij"],
        ["two runs", "abcd1234"],
    ])("refuses %s", (_name, value) => {
        expect(isWeakHeaderSecret(value)).toBe(true);
    });
});

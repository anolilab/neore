import { describe, expect, it } from "vitest";

import { capUtf8, generateDeviceSecret, isDeviceSecret, isFreshTimestamp, parseSignedPayload, signDevicePayload, verifyDevicePayload } from "./signing";

/**
 * The same vectors are pinned on the Rust side (`packages/device-core/src/envelope.rs`),
 * so a change to the wire format on either side fails both suites.
 */
const SECRET = "0123456789abcdef".repeat(4);
const VECTORS = [
    { domain: "call", payload: '{"v":1,"kind":"call"}', signature: "1b5fba44e5ec8d6a71b4b7d5b471382b89ca9b147ab0cf28976e9e7756a73ef6" },
    { domain: "result", payload: '{"v":1,"kind":"result"}', signature: "daa229ed46e84f7169dea3c844bd5e85f69954c9c8dbf8e602d2e6bdee544925" },
    { domain: "manifest", payload: '{"v":1,"kind":"manifest"}', signature: "594692da0c9e03e5b885fcecd59e21c8f9cc61c2bf6ca11f75da1ace7da8687f" },
    { domain: "progress", payload: '{"v":1,"kind":"progress"}', signature: "11754e18ca1e841537e220af075d8908a42cb8bca86d8f0f133068e3a5d479c0" },
    { domain: "turn", payload: '{"v":1,"kind":"turn"}', signature: "8b75ddba17829fcc48f06be01cd218becd5ebe06877e6b92800587cba4a946b4" },
    { domain: "upload", payload: '{"v":1,"kind":"upload"}', signature: "2eb42cf81aa660042f1289aa45be5f1625595dbe5575ddde914114cde70a0d1d" },
    { domain: "worktree_state", payload: '{"v":1,"kind":"worktree_state"}', signature: "77804c01580db102373da77dce6870b801a1c0e4f4bde4209470865ebf646b5d" },
    { domain: "files", payload: '{"v":1,"kind":"files"}', signature: "1306dc43f4db8a468d039422f368cd6a8070ae51b2f335574c1bfc6480d6ca3e" },
    { domain: "service", payload: '{"v":1,"kind":"service"}', signature: "e21fc6bd80a9dbbc5f299183fcf2507089fa9279691d01be4eb225a35b63e8ec" },
    { domain: "preview", payload: '{"v":1,"kind":"preview"}', signature: "7d73471ae58622b95c1610cbb786b7b1c802fe86d4d622a0e2ea3413879d2a2a" },
    { domain: "removed", payload: '{"v":1,"kind":"removed"}', signature: "81beaa92471e3aa8a8eb579b11aa142751cddfb601f6052b3e3433b92fa6fc77" },
    { domain: "agent_usage", payload: '{"v":1,"kind":"agent_usage"}', signature: "e658189cc9d75fde05f5ac22bd79f2fe6c1e37299dde8b56a1f3a21fe1853adb" },
    { domain: "job_end", payload: '{"v":1,"kind":"job_end"}', signature: "7b2e94284850d02e5f694e691e3ccd665a79f07b70350d27f7f0ccb65b855df4" },
    { domain: "load", payload: '{"v":1,"kind":"load"}', signature: "e7ccf07881cb0eb82ac242312e65340bd426fff95c490ff30bdf018ff30334fc" },
] as const;

describe("device signing", () => {
    it.each(VECTORS)("matches the shared $domain vector", async ({ domain, payload, signature }) => {
        await expect(signDevicePayload(SECRET, domain, payload)).resolves.toBe(signature);
        await expect(verifyDevicePayload(SECRET, domain, payload, signature)).resolves.toBe(true);
    });

    it("refuses a payload signed for another domain", async () => {
        const [call] = VECTORS;

        await expect(verifyDevicePayload(SECRET, "result", call.payload, call.signature)).resolves.toBe(false);
    });

    it("refuses a turn signature presented as any other domain, and the reverse", async () => {
        const turn = VECTORS.find(({ domain }) => domain === "turn")!;

        for (const domain of ["call", "manifest", "progress", "result"] as const) {
            await expect(verifyDevicePayload(SECRET, domain, turn.payload, turn.signature)).resolves.toBe(false);
        }

        await expect(verifyDevicePayload(SECRET, "turn", VECTORS[0].payload, VECTORS[0].signature)).resolves.toBe(false);
    });

    it("refuses an upload signature presented as a turn signature, and the reverse", async () => {
        const upload = VECTORS.find(({ domain }) => domain === "upload")!;
        const turn = VECTORS.find(({ domain }) => domain === "turn")!;

        await expect(verifyDevicePayload(SECRET, "turn", upload.payload, upload.signature)).resolves.toBe(false);
        await expect(verifyDevicePayload(SECRET, "upload", turn.payload, turn.signature)).resolves.toBe(false);
    });

    it.each(["preview", "worktree_state"] as const)("refuses a %s signature presented as any other domain, and the reverse", async (own) => {
        const signed = VECTORS.find(({ domain }) => domain === own)!;

        for (const { domain, payload, signature } of VECTORS) {
            if (domain === own) {
                continue;
            }

            await expect(verifyDevicePayload(SECRET, domain, signed.payload, signed.signature)).resolves.toBe(false);
            await expect(verifyDevicePayload(SECRET, own, payload, signature)).resolves.toBe(false);
        }
    });

    it("refuses a service signature presented as any other domain, and the reverse", async () => {
        const service = VECTORS.find(({ domain }) => domain === "service")!;

        for (const { domain, payload, signature } of VECTORS) {
            if (domain === "service") {
                continue;
            }

            await expect(verifyDevicePayload(SECRET, domain, service.payload, service.signature)).resolves.toBe(false);
            await expect(verifyDevicePayload(SECRET, "service", payload, signature)).resolves.toBe(false);
        }
    });

    it("refuses an altered payload, another secret and a malformed signature", async () => {
        const [call] = VECTORS;

        await expect(verifyDevicePayload(SECRET, "call", `${call.payload} `, call.signature)).resolves.toBe(false);
        await expect(verifyDevicePayload("f".repeat(64), "call", call.payload, call.signature)).resolves.toBe(false);
        await expect(verifyDevicePayload(SECRET, "call", call.payload, "not-hex")).resolves.toBe(false);
    });

    it("generates 64-hex secrets", () => {
        const secret = generateDeviceSecret();

        expect(isDeviceSecret(secret)).toBe(true);
        expect(generateDeviceSecret()).not.toBe(secret);
    });
});

describe("parseSignedPayload", () => {
    it("accepts the expected kind and device only", () => {
        const payload = JSON.stringify({ deviceId: "d1", kind: "result", v: 1 });

        expect(parseSignedPayload(payload, "result", "d1")).toMatchObject({ deviceId: "d1" });
        expect(parseSignedPayload(payload, "manifest", "d1")).toBeNull();
        expect(parseSignedPayload(payload, "result", "d2")).toBeNull();
        expect(parseSignedPayload("[1]", "result", "d1")).toBeNull();
        expect(parseSignedPayload("{", "result", "d1")).toBeNull();
    });
});

describe("isFreshTimestamp", () => {
    it("allows skew either side within the window", () => {
        expect(isFreshTimestamp(1000, 1500, 600)).toBe(true);
        expect(isFreshTimestamp(2000, 1500, 600)).toBe(true);
        expect(isFreshTimestamp(100, 1500, 600)).toBe(false);
        expect(isFreshTimestamp("1500", 1500, 600)).toBe(false);
    });
});

describe("capUtf8", () => {
    it("leaves short text alone", () => {
        expect(capUtf8("hello", 10)).toEqual({ text: "hello", truncated: false });
    });

    it("never splits a multi-byte character", () => {
        // "é" is two bytes: a 3-byte cap keeps one "é", not one and a half.
        expect(capUtf8("éé", 3)).toEqual({ text: "é", truncated: true });
        // "😀" is four bytes.
        expect(capUtf8("a😀", 4)).toEqual({ text: "a", truncated: true });
    });
});

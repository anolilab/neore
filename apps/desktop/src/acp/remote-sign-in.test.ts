/**
 * The table of methods another device may start, and the documents the calls answer with. The table is pinned to the core's
 * (`packages/device-core/tests/common/remote_sign_in.json`); the documents are shaped to what the core signs
 * (`packages/device-core/src/acp_auth.rs`), which refuses any other.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { attemptDocument, statusDocument } from "./remote-auth";
import { isRemoteMethod, REMOTE_SIGN_IN_METHODS } from "./remote-sign-in";
import type { SignInAttempt, SignInStatus } from "./sign-in";

const SHARED_FILE = fileURLToPath(new URL("../../../../packages/device-core/tests/common/remote_sign_in.json", import.meta.url));
const SHARED = JSON.parse(readFileSync(SHARED_FILE, "utf8")) as { agent: string; method: string }[];

/** An escaped unpaired surrogate in JSON text. */
const LONE_ESCAPE = /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/iu;

const UNMATCHED = /[\uD800-\uDFFF]/u;

/** What the published Codex adapter calls itself in its handshake (`agentInfo.name`): its npm package. */
const CODEX = "@agentclientprotocol/codex-acp";

const byText = (left: string, right: string): number => left.localeCompare(right);

describe("the methods another device may start", () => {
    it("is the table the core keeps, agent by agent and method by method", () => {
        const ours = [...REMOTE_SIGN_IN_METHODS].flatMap(([agent, methods]) => [...methods].map((method) => `${agent} ${method}`));
        const theirs = SHARED.map((entry) => `${entry.agent} ${entry.method}`);

        expect(ours.toSorted(byText)).toStrictEqual(theirs.toSorted(byText));
    });

    it("allows a listed method of its agent, and refuses an unlisted one, another agent's, and a name that only looks like a key", () => {
        expect(isRemoteMethod(CODEX, "chat-gpt-device-code")).toBe(true);
        expect(isRemoteMethod(CODEX, "chat-gpt")).toBe(false);
        expect(isRemoteMethod(CODEX, "login")).toBe(false);
        expect(isRemoteMethod("another-agent", "chat-gpt-device-code")).toBe(false);
        expect(isRemoteMethod("", "chat-gpt-device-code")).toBe(false);
        expect(isRemoteMethod("constructor", "x")).toBe(false);
        expect(isRemoteMethod("__proto__", "x")).toBe(false);
    });
});

const attempt = (change: Partial<SignInAttempt> = {}): SignInAttempt => {
    return { agentKey: "codex", id: "a1b2c3d4e5f60718", methodId: "device", methodName: "Device code", revision: 3, state: "waiting", ...change };
};

describe("the documents the calls answer with", () => {
    it("carries the link and the agent's words only while the attempt waits", () => {
        const waiting = JSON.parse(attemptDocument(attempt({ link: { host: "login.example.com", url: "https://login.example.com/device" }, message: "Enter ABCD-1234" }))) as Record<string, unknown>;

        expect(waiting).toStrictEqual({
            attemptId: "a1b2c3d4e5f60718",
            kind: "attempt",
            link: "https://login.example.com/device",
            message: "Enter ABCD-1234",
            methodName: "Device code",
            revision: 3,
            state: "waiting",
        });

        const ended = JSON.parse(attemptDocument(attempt({ link: { host: "login.example.com", url: "https://login.example.com/device" }, message: "Enter ABCD-1234", reason: "timed_out", state: "failed" }))) as Record<string, unknown>;

        expect(ended).not.toHaveProperty("link");
        expect(ended).not.toHaveProperty("message");
        expect(ended).toMatchObject({ reason: "timed_out", state: "failed" });
    });

    it("leaves out the agent's own error text and any state-less detail", () => {
        const document = attemptDocument(attempt({ error: "the provider said: token sk-secret", reason: "agent_error", state: "failed" }));

        expect(document).not.toContain("sk-secret");
        expect(JSON.parse(document)).not.toHaveProperty("error");
    });

    it("cuts a method name between characters and leaves no unmatched surrogate, which the core refuses", () => {
        // An emoji is two UTF-16 units: a cut by units at 80 would split it, and a lone half would be signed as an escape.
        const astral = `${"x".repeat(79)}\u{1F600}more`;
        const lone = `a\u{D83D}${"y".repeat(5)}`;

        for (const name of [astral, lone]) {
            const document = attemptDocument(attempt({ methodName: name }));
            const parsed = JSON.parse(document) as { methodName: string };

            expect(parsed.methodName).not.toMatch(UNMATCHED);
            expect([...parsed.methodName].length).toBeLessThanOrEqual(80);
            expect(document).not.toMatch(LONE_ESCAPE);
        }

        const kept = JSON.parse(attemptDocument(attempt({ methodName: astral }))) as { methodName: string };

        expect(kept.methodName).toBe(`${"x".repeat(79)}\u{1F600}`);
    });

    it("cleans a method name and leaves out a method the core would refuse", () => {
        const cleaned = JSON.parse(attemptDocument(attempt({ methodName: "Device\u{1B}[31m code" }))) as { methodName: string };

        expect(cleaned.methodName).toBe("Device [31m code");

        const status: SignInStatus = {
            agentKey: "codex",
            canSignOut: true,
            checkedAt: 1,
            detail: "the agent said: token sk-secret",
            methods: [
                { id: "device", kind: "agent", name: "Device code", remote: true },
                { id: "has space", kind: "agent", name: "Spaced id" },
                { id: "empty", kind: "agent", name: "\u{7}" },
                { id: "login", kind: "terminal", name: "Login command" },
            ],
            state: "signed_out",
        };
        const document = statusDocument(status);

        expect(document).not.toContain("sk-secret");
        expect(JSON.parse(document)).toStrictEqual({
            canSignOut: true,
            kind: "status",
            methods: [
                { id: "device", kind: "agent", name: "Device code", remote: true },
                { id: "login", kind: "terminal", name: "Login command", remote: false },
            ],
            state: "signed_out",
        });
    });
});
